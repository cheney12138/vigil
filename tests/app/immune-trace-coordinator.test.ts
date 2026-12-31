import { mkdtempSync, rmSync } from 'node:fs';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { UnixSocketServer } from '../../src/adapters/ipc/unix-socket-server.js';
import { createImmuneTraceStore } from '../../src/adapters/smartflow/immune-trace-store.js';
import { ImmuneTraceCoordinator } from '../../src/app/daemon/immune-trace-coordinator.js';
import { LiveDaemon } from '../../src/app/live-daemon.js';
import { buildDeterministicTraceId } from '../../src/domain/immune-trace.js';
import { SessionEngine } from '../../src/domain/index.js';
import type {
  FactEvent,
  ImmuneTraceRecord,
  RuleAlert,
  SessionHygieneReport,
  SessionProjection,
  WorkWave,
  WorkspaceSummary,
} from '../../src/domain/types.js';
import type {
  IpcServerMessage,
  L2DiagnosisRequest,
  LiveFactsBatch,
  LiveIngestionPort,
  LiveSessionSnapshot,
  SemanticAnnotation,
  SemanticDiagnoserPort,
} from '../../src/ports/index.js';

const tempDirs: string[] = [];
const cleanupFns: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix = 'vigil-immune-coord-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

class ControlledIngestion implements LiveIngestionPort {
  onBatch: ((batch: LiveFactsBatch) => void) | undefined;
  async start(onBatch: (batch: LiveFactsBatch) => void): Promise<void> {
    this.onBatch = onBatch;
  }
  async stop(): Promise<void> {}
}

class NoopDiagnoser implements SemanticDiagnoserPort {
  readonly name = 'noop';
  async diagnose(request: L2DiagnosisRequest): Promise<SemanticAnnotation> {
    return {
      id: `ann:${request.episode.id}`,
      targetEpisodeId: request.episode.id,
      verdict: 'uncertain',
      confidence: 'low',
      citedFactIds: [],
      verificationStatus: 'degraded_offline',
      oneLineSummary: 'noop',
      createdAt: Date.now(),
    };
  }
}

async function sendIpcRequest(
  socketPath: string,
  payload: Record<string, unknown>,
  expectedType: string,
): Promise<IpcServerMessage> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath);
    socket.setEncoding('utf8');
    let buffer = '';
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`IPC 请求超时：${expectedType}`));
    }, 4000);

    socket.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });

    socket.on('data', (chunk: string) => {
      buffer += chunk;
      let idx = buffer.indexOf('\n');
      while (idx !== -1) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (line.length > 0) {
          const msg = JSON.parse(line) as IpcServerMessage;
          if (msg.type === expectedType) {
            clearTimeout(timer);
            socket.destroy();
            resolve(msg);
            return;
          }
        }
        idx = buffer.indexOf('\n');
      }
    });

    socket.on('connect', () => {
      socket.write(`${JSON.stringify(payload)}\n`);
    });
  });
}

function makeAlert(overrides: Partial<RuleAlert> = {}): RuleAlert {
  return {
    id: 'alert-err-loop-1',
    code: 'error_loop',
    severity: 'alert',
    episodeId: 'ep-1',
    title: '连续重试失败',
    detail: 'npm test 连续失败 3 次',
    factIds: ['f1', 'f2', 'f3'],
    metricValue: 3,
    threshold: 3,
    detectedAt: 1_736_000_005_000,
    ...overrides,
  };
}

function makeSessionSnapshot(alert: RuleAlert): LiveSessionSnapshot {
  const projection: SessionProjection = {
    sessionId: 'sess-alert-1',
    agentType: 'pi',
    cwd: '/workspace/demo',
    lifecycleState: 'thinking',
    health: 'alert',
    currentTurnPrompt: 'fix tests',
    episodes: [
      {
        id: 'ep-1',
        turnIndex: 0,
        phase: 'recovering',
        startedAt: 1_736_000_000_000,
        factIds: ['f1', 'f2', 'f3'],
        actionCount: 3,
        toolsUsed: { bash: 3 },
        evidenceLevel: 'failing_loop',
        touchedFiles: [],
        inspectedFiles: [],
        probeCount: 0,
        verifyPassCount: 0,
        verifyFailCount: 3,
        mutationCount: 0,
        ruleAlerts: [alert],
      },
    ],
    turns: [],
    alerts: [alert],
    annotations: [],
    summary: {
      totalTurns: 1,
      totalFacts: 4,
      totalActions: 3,
      totalMutations: 0,
      totalVerifies: 3,
      verifyPassCount: 0,
      verifyFailCount: 3,
      probeCount: 0,
      errorCount: 3,
      compactionCount: 0,
      uniqueTouchedFiles: [],
      durationMs: 5000,
      unverifiedMutationsRemaining: 0,
    },
    pendingL2Triggers: [],
  };

  return {
    sessionId: 'sess-alert-1',
    agentType: 'pi',
    cwd: '/workspace/demo',
    projectName: 'demo',
    isActive: true,
    lastActivityAt: 1_736_000_005_000,
    liveState: 'thinking',
    headline: 'fixing tests',
    projection,
  };
}

function makeHygieneWorkspace(level: SessionHygieneReport['level']): WorkspaceSummary {
  const hygiene: SessionHygieneReport = {
    sessionId: 'sess-hygiene-1',
    level,
    headline: '建议开启新会话',
    summary: '上下文压缩后残留仍占 52%，且近 5 轮延迟翻倍至 18.2s',
    reasons: [
      {
        code: 'compaction_floor_high',
        severity: 'alert',
        label: '压缩基底过高',
        detail: '压缩后仍有 52% 上下文被占用',
      },
    ],
    compactionCount: 4,
    latestContextTokens: 168_000,
    contextWindowTokens: 200_000,
    contextFillRatio: 0.84,
    postCompactionFloorTokens: 104_000,
    postCompactionFloorRatio: 0.52,
    activeWindowImageCount: 2,
    sessionAgeHours: 3.5,
    turnCount: 28,
    recentMedianLatencyMs: 18_200,
    latencyDegradationRatio: 2.8,
  };

  const wave: WorkWave = {
    id: 'wave:single:sess-hygiene-1:turn-28',
    mode: 'single_turn',
    title: '长会话开发',
    summary: '修改核心模块',
    userPrompt: '继续重构',
    agentTypes: ['antigravity'],
    startedAt: 1_736_000_010_000,
    endedAt: 1_736_000_020_000,
    isRunning: false,
    runningWorkerCount: 0,
    totalWorkerCount: 1,
    health: 'alert',
    evidenceLevel: 'verified_pass',
    actionCount: 5,
    mutationCount: 2,
    verifyPassCount: 1,
    verifyFailCount: 0,
    touchedFiles: ['src/index.ts'],
    inspectedFiles: [],
    primarySessionId: 'sess-hygiene-1',
    dominantPhase: 'mutating',
    microSteps: [],
    workers: [],
    sessionHygiene: hygiene,
  };

  return {
    id: 'ws:demo',
    projectName: 'demo',
    cwd: '/workspace/demo',
    agentTypes: ['antigravity'],
    primarySessionId: 'sess-hygiene-1',
    isBusy: false,
    activeWorkerCount: 0,
    totalSessionCount: 1,
    health: 'alert',
    lastActivityAt: 1_736_000_020_000,
    headline: '长会话开发',
    waves: [wave],
  };
}

afterEach(async () => {
  while (cleanupFns.length > 0) {
    const fn = cleanupFns.pop();
    if (fn !== undefined) {
      await fn();
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('ImmuneTraceCoordinator', () => {
  it('records anomaly and hygiene rollover alerts idempotently and mounts traceId', () => {
    const dir = makeTempDir();
    const dbPath = join(dir, 'trace.db');
    const store = createImmuneTraceStore({ dbPath });
    let nowMs = 1_736_000_030_000;
    const coordinator = new ImmuneTraceCoordinator({
      store,
      now: () => nowMs,
    });

    const alert = makeAlert();
    const session = makeSessionSnapshot(alert);
    const decoratedSessions1 = coordinator.decorateSessionsWithAlertTraces([session]);
    const decoratedSessions2 = coordinator.decorateSessionsWithAlertTraces([session]);

    const expectedAlertTraceId = buildDeterministicTraceId([
      'anomaly',
      'sess-alert-1',
      'alert-err-loop-1',
    ]);
    expect(decoratedSessions1[0]!.projection.alerts[0]!.traceId).toBe(expectedAlertTraceId);
    expect(decoratedSessions1[0]!.projection.episodes[0]!.ruleAlerts[0]!.traceId).toBe(
      expectedAlertTraceId,
    );
    expect(decoratedSessions2[0]!.projection.alerts[0]!.traceId).toBe(expectedAlertTraceId);

    const anomalyRecord = store.getById(expectedAlertTraceId);
    expect(anomalyRecord).toBeDefined();
    expect(anomalyRecord?.category).toBe('anomaly');
    expect(anomalyRecord?.mode).toBe('alert');
    expect(anomalyRecord?.ruleId).toBe('error_loop');
    expect(anomalyRecord?.counterfactual.status).toBe('inconclusive');
    expect(anomalyRecord?.counterfactual.note).toBe('alert_only');

    const watchWs = makeHygieneWorkspace('watch');
    const decoratedWatch = coordinator.decorateWorkspacesWithHygieneTraces([watchWs]);
    expect(decoratedWatch[0]!.waves[0]!.sessionHygiene?.traceId).toBeUndefined();

    const rolloverWs = makeHygieneWorkspace('rollover_recommended');
    const decoratedRollover1 = coordinator.decorateWorkspacesWithHygieneTraces([rolloverWs]);
    const decoratedRollover2 = coordinator.decorateWorkspacesWithHygieneTraces([rolloverWs]);

    const expectedHygieneTraceId = buildDeterministicTraceId([
      'hygiene',
      'sess-hygiene-1',
      '28',
      'compaction_floor_high',
    ]);
    expect(decoratedRollover1[0]!.waves[0]!.sessionHygiene?.traceId).toBe(expectedHygieneTraceId);
    expect(decoratedRollover2[0]!.waves[0]!.sessionHygiene?.traceId).toBe(expectedHygieneTraceId);

    const hygieneRecord = store.getById(expectedHygieneTraceId);
    expect(hygieneRecord).toBeDefined();
    expect(hygieneRecord?.category).toBe('hygiene');
    expect(hygieneRecord?.ruleId).toBe('compaction_floor_high');
    expect(hygieneRecord?.evidence.metrics?.compactionCount).toBe(4);
    expect(hygieneRecord?.evidence.metrics?.turnCount).toBe(28);
    expect(hygieneRecord?.evidence.metrics?.latestContextTokens).toBe(168_000);
    expect(hygieneRecord?.evidence.metrics?.activeWindowImageCount).toBe(2);
    expect(hygieneRecord?.evidence.metrics?.recentMedianLatencyMs).toBe(18_200);
    expect(hygieneRecord?.evidence.metrics?.latencyDegradationRatio).toBe(2.8);

    const allRows = store.listRecent({ limit: 50 });
    expect(allRows).toHaveLength(2);
  });

  it('evaluates non-hook wave shadow_unverified_stop and deduplicates by waveId and 15s window', () => {
    const dir = makeTempDir();
    const dbPath = join(dir, 'trace.db');
    const store = createImmuneTraceStore({ dbPath });
    const nowMs = 1_736_000_100_000;
    const coordinator = new ImmuneTraceCoordinator({
      store,
      now: () => nowMs,
    });

    const turnFacts: FactEvent[] = [
      {
        id: 'u1',
        parentId: null,
        ts: nowMs - 20_000,
        kind: 'user_prompt',
        text: 'turn 1',
      },
      {
        id: 't1-cmd',
        parentId: 'u1',
        ts: nowMs - 19_000,
        kind: 'action_started',
        callId: 'c1',
        tool: 'bash',
        category: 'verify',
        command: 'npm test',
      },
      {
        id: 'u2',
        parentId: 't1-cmd',
        ts: nowMs - 5_000,
        kind: 'user_prompt',
        text: 'turn 2',
      },
      {
        id: 't2-edit',
        parentId: 'u2',
        ts: nowMs - 2_000,
        kind: 'action_started',
        callId: 'c2',
        tool: 'edit',
        category: 'mutate',
        targetPath: 'src/app/feature.ts',
      },
      {
        id: 't2-edit-done',
        parentId: 't2-edit',
        ts: nowMs - 1_500,
        kind: 'action_finished',
        callId: 'c2',
        tool: 'edit',
        isError: false,
      },
    ];

    const trace1 = coordinator.evaluateSettledWaveShadowStop({
      sessionId: 'sess-agy-1',
      waveId: 'wave-2',
      agent: 'antigravity',
      projectKey: '/workspace/demo',
      facts: turnFacts,
      nowMs,
    });
    expect(trace1).not.toBeNull();
    expect(trace1?.ruleId).toBe('shadow_unverified_stop');
    expect(trace1?.evidence.affectedFiles).toEqual(['src/app/feature.ts']);

    // Same waveId -> deduplicated
    const dupWave = coordinator.evaluateSettledWaveShadowStop({
      sessionId: 'sess-agy-1',
      waveId: 'wave-2',
      agent: 'antigravity',
      facts: turnFacts,
      nowMs: nowMs + 1000,
    });
    expect(dupWave).toBeNull();

    // Hook-recorded shadow_unverified_stop within 15s for codex -> deduplicated
    const hookTrace: ImmuneTraceRecord = {
      traceId: 'it_hook_codex_1',
      timestamp: nowMs,
      sessionId: 'sess-codex-1',
      agent: 'codex',
      ruleId: 'shadow_unverified_stop',
      category: 'immune_shadow',
      mode: 'shadow',
      evidence: {
        citedFactIds: ['f-hook'],
        summary: 'hook recorded',
        affectedFiles: ['src/x.ts'],
      },
      counterfactual: { status: 'pending' },
      userFeedback: 'none',
    };
    store.record(hookTrace);

    const dupHook = coordinator.evaluateSettledWaveShadowStop({
      sessionId: 'sess-codex-1',
      waveId: 'wave-codex-2',
      agent: 'codex',
      facts: turnFacts,
      nowMs: nowMs + 5000,
    });
    expect(dupHook).toBeNull();
    expect(store.listRecent({ sessionId: 'sess-codex-1' })).toHaveLength(1);
  });

  it('settles pending counterfactuals with confirmed_waste, self_recovered, and 60s inconclusive guard', () => {
    const dir = makeTempDir();
    const dbPath = join(dir, 'trace.db');
    const store = createImmuneTraceStore({ dbPath });
    let clock = 1_736_000_200_000;
    const coordinator = new ImmuneTraceCoordinator({
      store,
      now: () => clock,
    });

    const loopWaste: ImmuneTraceRecord = {
      traceId: 'it_loop_waste',
      timestamp: clock,
      sessionId: 'sess-cf',
      agent: 'pi',
      ruleId: 'shadow_loop_breaker',
      category: 'immune_shadow',
      mode: 'shadow',
      evidence: {
        citedFactIds: ['f1'],
        summary: 'loop',
        commandNormalized: 'npm test',
        errorFingerprint: 'typeerror: boom',
      },
      counterfactual: { status: 'pending' },
      userFeedback: 'none',
    };

    const loopRecovered: ImmuneTraceRecord = {
      traceId: 'it_loop_rec',
      timestamp: clock,
      sessionId: 'sess-cf-rec',
      agent: 'pi',
      ruleId: 'shadow_loop_breaker',
      category: 'immune_shadow',
      mode: 'shadow',
      evidence: {
        citedFactIds: ['f2'],
        summary: 'loop rec',
        commandNormalized: 'npm run build',
        errorFingerprint: 'syntaxerror: bad',
      },
      counterfactual: { status: 'pending' },
      userFeedback: 'none',
    };

    const unverifiedPending: ImmuneTraceRecord = {
      traceId: 'it_unv_inc',
      timestamp: clock,
      sessionId: 'sess-cf-inc',
      agent: 'antigravity',
      ruleId: 'shadow_unverified_stop',
      category: 'immune_shadow',
      mode: 'shadow',
      evidence: {
        citedFactIds: [],
        summary: 'unverified',
        affectedFiles: ['src/a.ts'],
      },
      counterfactual: { status: 'pending' },
      userFeedback: 'none',
    };

    store.record(loopWaste);
    store.record(loopRecovered);
    store.record(unverifiedPending);

    // 1. confirmed_waste
    const wasteSettled = coordinator.settlePendingCounterfactuals({
      sessionId: 'sess-cf',
      facts: [
        {
          id: 's1',
          parentId: null,
          ts: clock + 1000,
          kind: 'action_started',
          callId: 'c1',
          tool: 'bash',
          category: 'verify',
          command: 'npm test',
        },
        {
          id: 'e1',
          parentId: 's1',
          ts: clock + 3000,
          kind: 'action_finished',
          callId: 'c1',
          tool: 'bash',
          isError: true,
          durationMs: 2000,
          errorSummary: 'TypeError: boom',
        },
      ],
      nowMs: clock + 4000,
    });
    expect(wasteSettled).toBe(1);
    expect(store.getById('it_loop_waste')?.counterfactual.status).toBe('confirmed_waste');

    // 2. self_recovered
    const recSettled = coordinator.settlePendingCounterfactuals({
      sessionId: 'sess-cf-rec',
      facts: [
        {
          id: 's2',
          parentId: null,
          ts: clock + 1000,
          kind: 'action_started',
          callId: 'c2',
          tool: 'bash',
          category: 'verify',
          command: 'npm run build',
        },
        {
          id: 'e2',
          parentId: 's2',
          ts: clock + 2000,
          kind: 'action_finished',
          callId: 'c2',
          tool: 'bash',
          isError: false,
          durationMs: 1000,
        },
      ],
      nowMs: clock + 3000,
    });
    expect(recSettled).toBe(1);
    expect(store.getById('it_loop_rec')?.counterfactual.status).toBe('self_recovered');

    // 3. inconclusive guard: waveSettled=true at 90s without new user prompt -> stays pending (NOT killed at 60s)
    const earlyInconclusive = coordinator.settlePendingCounterfactuals({
      sessionId: 'sess-cf-inc',
      facts: [],
      waveSettled: true,
      nowMs: clock + 20_000,
    });
    expect(earlyInconclusive).toBe(0);
    expect(store.getById('it_unv_inc')?.counterfactual.status).toBe('pending');

    const at90sWithoutPrompt = coordinator.settlePendingCounterfactuals({
      sessionId: 'sess-cf-inc',
      facts: [],
      waveSettled: true,
      nowMs: clock + 90_000,
    });
    expect(at90sWithoutPrompt).toBe(0);
    expect(store.getById('it_unv_inc')?.counterfactual.status).toBe('pending');

    // After exceeding orphanMinAgeMs (30m) with zero interaction -> archives as inconclusive
    const lateInconclusive = coordinator.settlePendingCounterfactuals({
      sessionId: 'sess-cf-inc',
      facts: [],
      waveSettled: true,
      nowMs: clock + 31 * 60_000,
    });
    expect(lateInconclusive).toBe(1);
    expect(store.getById('it_unv_inc')?.counterfactual.status).toBe('inconclusive');
  });

  it('keeps shadow_unverified_stop pending after 90s without prompt, settles confirmed_waste at 5m on rework/error prompt, and archives inconclusive after 30m orphan window', () => {
    const dir = makeTempDir();
    const dbPath = join(dir, 'trace.db');
    const store = createImmuneTraceStore({ dbPath });
    const baseMs = 1_736_000_250_000;
    const coordinator = new ImmuneTraceCoordinator({
      store,
      now: () => baseMs,
    });

    const recordStop = (traceId: string, sessionId: string, filePath: string): void => {
      store.record({
        traceId,
        timestamp: baseMs,
        sessionId,
        agent: 'antigravity',
        ruleId: 'shadow_unverified_stop',
        category: 'immune_shadow',
        mode: 'shadow',
        evidence: {
          citedFactIds: [],
          summary: 'unverified stop',
          affectedFiles: [filePath],
        },
        counterfactual: { status: 'pending' },
        userFeedback: 'none',
      });
    };

    // Case 1: 90s without new prompt -> remains pending in both settlePendingCounterfactuals and settleAgedPendingCounterfactuals
    recordStop('it_90s_pending', 'sess-wait-user', 'src/feature.ts');
    expect(
      coordinator.settlePendingCounterfactuals({
        sessionId: 'sess-wait-user',
        facts: [],
        waveSettled: true,
        nowMs: baseMs + 90_000,
      }),
    ).toBe(0);
    expect(
      coordinator.settleAgedPendingCounterfactuals({
        factsBySessionId: new Map([['sess-wait-user', []]]),
        nowMs: baseMs + 90_000,
      }),
    ).toBe(0);
    expect(store.getById('it_90s_pending')?.counterfactual.status).toBe('pending');

    // Case 2A: 5 minutes later user sends "报错了，没编译过" -> confirmed_waste
    const promptWasteSettled = coordinator.settlePendingCounterfactuals({
      sessionId: 'sess-wait-user',
      facts: [],
      nextUserPromptText: '报错了，没编译过',
      nowMs: baseMs + 5 * 60_000,
    });
    expect(promptWasteSettled).toBe(1);
    expect(store.getById('it_90s_pending')?.counterfactual.status).toBe('confirmed_waste');

    // Case 2B: 5 minutes later agent reworks same affected file -> confirmed_waste
    recordStop('it_rework_waste', 'sess-rework-user', 'src/rework.ts');
    expect(
      coordinator.settleAgedPendingCounterfactuals({
        factsBySessionId: new Map([['sess-rework-user', []]]),
        nowMs: baseMs + 90_000,
      }),
    ).toBe(0);
    expect(store.getById('it_rework_waste')?.counterfactual.status).toBe('pending');

    const reworkSettled = coordinator.settlePendingCounterfactuals({
      sessionId: 'sess-rework-user',
      facts: [
        {
          id: 'rw-1',
          parentId: null,
          ts: baseMs + 5 * 60_000,
          kind: 'action_started',
          callId: 'c-rw-1',
          tool: 'edit_file',
          category: 'mutate',
          targetPath: 'src/rework.ts',
        },
        {
          id: 'rw-2',
          parentId: 'rw-1',
          ts: baseMs + 5 * 60_000 + 2000,
          kind: 'action_finished',
          callId: 'c-rw-1',
          tool: 'edit_file',
          isError: false,
          durationMs: 2000,
        },
      ],
      nowMs: baseMs + 5 * 60_000 + 3000,
    });
    expect(reworkSettled).toBe(1);
    expect(store.getById('it_rework_waste')?.counterfactual.status).toBe('confirmed_waste');

    // Case 3: Over 30m (default orphanMinAgeMs) with no interaction -> archived as inconclusive; custom orphanMinAgeMs overrides threshold
    recordStop('it_30m_orphan', 'sess-silent-30m', 'src/silent.ts');
    expect(
      coordinator.settleAgedPendingCounterfactuals({
        factsBySessionId: new Map([['sess-silent-30m', []]]),
        nowMs: baseMs + 25 * 60_000,
      }),
    ).toBe(0);
    expect(store.getById('it_30m_orphan')?.counterfactual.status).toBe('pending');

    expect(
      coordinator.settleAgedPendingCounterfactuals({
        factsBySessionId: new Map([['sess-silent-30m', []]]),
        nowMs: baseMs + 31 * 60_000,
      }),
    ).toBe(1);
    expect(store.getById('it_30m_orphan')?.counterfactual.status).toBe('inconclusive');

    recordStop('it_custom_orphan', 'sess-custom-orphan', 'src/custom.ts');
    expect(
      coordinator.settleAgedPendingCounterfactuals({
        factsBySessionId: new Map([['sess-custom-orphan', []]]),
        nowMs: baseMs + 120_000,
        orphanMinAgeMs: 120_000,
      }),
    ).toBe(1);
    expect(store.getById('it_custom_orphan')?.counterfactual.status).toBe('inconclusive');
  });

  it('routes immune_trace_get, immune_trace_feedback, and immune_audit_summary over LiveDaemon IPC', async () => {
    const dir = makeTempDir('vigil-immune-ipc-');
    const homeDir = join(dir, 'home');
    const dbPath = join(homeDir, '.smartflow', 'trace.db');
    const socketPath = join(dir, 'pulse.sock');
    const store = createImmuneTraceStore({ dbPath });
    const ingestion = new ControlledIngestion();
    const ipc = new UnixSocketServer({ socketPath });

    const daemon = new LiveDaemon({
      ingestion,
      ipc,
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      homeDir,
      immuneTraceStore: store,
      runtimeStateStore: null,
    });

    await daemon.start();
    cleanupFns.push(async () => {
      await daemon.stop();
    });

    const baseTs = Date.now() - 10_000;
    ingestion.onBatch?.({
      sessionId: 'sess-ipc-pi',
      agentType: 'pi',
      cwd: '/workspace/app',
      sourcePath: join(dir, 'sess.jsonl'),
      events: [
        {
          id: 'f-meta',
          parentId: null,
          ts: baseTs,
          kind: 'session_meta',
          sessionId: 'sess-ipc-pi',
          cwd: '/workspace/app',
          agentType: 'pi',
        },
        {
          id: 'f-prompt',
          parentId: 'f-meta',
          ts: baseTs + 100,
          kind: 'user_prompt',
          text: 'update handler',
        },
        {
          id: 'f-edit',
          parentId: 'f-prompt',
          ts: baseTs + 200,
          kind: 'action_started',
          callId: 'c-edit',
          tool: 'edit',
          category: 'mutate',
          targetPath: 'src/handler.ts',
        },
        {
          id: 'f-edit-end',
          parentId: 'f-edit',
          ts: baseTs + 300,
          kind: 'action_finished',
          callId: 'c-edit',
          tool: 'edit',
          isError: false,
        },
        {
          id: 'f-idle',
          parentId: 'f-edit-end',
          ts: baseTs + 400,
          kind: 'lifecycle',
          state: 'idle',
        },
      ],
      warnings: [],
    });

    const traces = store.listRecent({ sessionId: 'sess-ipc-pi' });
    expect(traces).toHaveLength(1);
    const targetTraceId = traces[0]!.traceId;
    expect(traces[0]!.ruleId).toBe('shadow_unverified_stop');

    const detailMsg = await sendIpcRequest(
      socketPath,
      { type: 'immune_trace_get', requestId: 'req-1', traceId: targetTraceId },
      'immune_trace_detail',
    );
    expect(detailMsg.type).toBe('immune_trace_detail');
    if (detailMsg.type === 'immune_trace_detail') {
      expect(detailMsg.ok).toBe(true);
      expect(detailMsg.requestId).toBe('req-1');
      expect(detailMsg.traceId).toBe(targetTraceId);
      expect(detailMsg.trace?.ruleId).toBe('shadow_unverified_stop');
    }

    const fbMsg = await sendIpcRequest(
      socketPath,
      {
        type: 'immune_trace_feedback',
        requestId: 'req-2',
        traceId: targetTraceId,
        feedback: 'helpful',
        note: 'caught missing test',
      },
      'immune_trace_feedback_result',
    );
    expect(fbMsg.type).toBe('immune_trace_feedback_result');
    if (fbMsg.type === 'immune_trace_feedback_result') {
      expect(fbMsg.ok).toBe(true);
      expect(fbMsg.requestId).toBe('req-2');
      expect(fbMsg.feedback).toBe('helpful');
    }

    const summaryMsg = await sendIpcRequest(
      socketPath,
      { type: 'immune_audit_summary', requestId: 'req-3', sinceDays: 7 },
      'immune_audit_summary_result',
    );
    expect(summaryMsg.type).toBe('immune_audit_summary_result');
    if (summaryMsg.type === 'immune_audit_summary_result') {
      expect(summaryMsg.ok).toBe(true);
      expect(summaryMsg.requestId).toBe('req-3');
      expect(summaryMsg.summary.totalTraces).toBe(1);
      expect(summaryMsg.summary.rules[0]?.helpfulFeedback).toBe(1);
    }

    // Invalid feedback rejected cleanly
    const badFbMsg = await sendIpcRequest(
      socketPath,
      {
        type: 'immune_trace_feedback',
        requestId: 'req-4',
        traceId: targetTraceId,
        feedback: 'invalid_value',
      },
      'immune_trace_feedback_result',
    );
    if (badFbMsg.type === 'immune_trace_feedback_result') {
      expect(badFbMsg.ok).toBe(false);
    }
  });

  it('skips shadow_unverified_stop when isSubagent is true', () => {
    const dir = makeTempDir();
    const dbPath = join(dir, 'trace.db');
    const store = createImmuneTraceStore({ dbPath });
    const nowMs = 1_736_000_300_000;
    const coordinator = new ImmuneTraceCoordinator({
      store,
      now: () => nowMs,
    });

    const subagentFacts: FactEvent[] = [
      {
        id: 'u1',
        parentId: null,
        ts: nowMs - 5_000,
        kind: 'user_prompt',
        text: 'implement helper',
      },
      {
        id: 'e1',
        parentId: 'u1',
        ts: nowMs - 2_000,
        kind: 'action_started',
        callId: 'c1',
        tool: 'edit',
        category: 'mutate',
        targetPath: 'src/helper.ts',
      },
      {
        id: 'e1-done',
        parentId: 'e1',
        ts: nowMs - 1_000,
        kind: 'action_finished',
        callId: 'c1',
        tool: 'edit',
        isError: false,
      },
    ];

    const skipped = coordinator.evaluateSettledWaveShadowStop({
      sessionId: 'sess-subagent-1',
      waveId: 'wave-sub-1',
      agent: 'antigravity',
      facts: subagentFacts,
      isSubagent: true,
      nowMs,
    });
    expect(skipped).toBeNull();
    expect(store.listRecent({ sessionId: 'sess-subagent-1' })).toHaveLength(0);
  });

  it('sweeps aged pending counterfactuals for idle, busy, and orphan sessions', () => {
    const dir = makeTempDir();
    const dbPath = join(dir, 'trace.db');
    const store = createImmuneTraceStore({ dbPath });
    const nowMs = 1_736_000_500_000;
    const coordinator = new ImmuneTraceCoordinator({
      store,
      now: () => nowMs,
    });

    // 1. Busy session aged > 60s -> skipped (remains pending)
    store.record({
      traceId: 'it_busy_aged',
      timestamp: nowMs - 120_000,
      sessionId: 'sess-busy',
      agent: 'pi',
      ruleId: 'shadow_unverified_stop',
      category: 'immune_shadow',
      mode: 'shadow',
      evidence: { citedFactIds: [], summary: 'busy', affectedFiles: ['src/a.ts'] },
      counterfactual: { status: 'pending' },
      userFeedback: 'none',
    });

    // 2. Idle session aged 90s with no subsequent facts -> stays pending (NOT killed at 60s)
    store.record({
      traceId: 'it_idle_aged',
      timestamp: nowMs - 90_000,
      sessionId: 'sess-idle',
      agent: 'antigravity',
      ruleId: 'shadow_unverified_stop',
      category: 'immune_shadow',
      mode: 'shadow',
      evidence: { citedFactIds: [], summary: 'idle', affectedFiles: ['src/b.ts'] },
      counterfactual: { status: 'pending' },
      userFeedback: 'none',
    });

    // 3. Idle session aged > 60s with subsequent verify pass -> self_recovered
    store.record({
      traceId: 'it_idle_recovered',
      timestamp: nowMs - 90_000,
      sessionId: 'sess-rec',
      agent: 'pi',
      ruleId: 'shadow_loop_breaker',
      category: 'immune_shadow',
      mode: 'shadow',
      evidence: {
        citedFactIds: ['f1'],
        summary: 'loop',
        commandNormalized: 'npm test',
        errorFingerprint: 'typeerror: x',
      },
      counterfactual: { status: 'pending' },
      userFeedback: 'none',
    });

    // 4. Orphan trace (no session in memory) < 30 min -> remains pending; >= 30 min -> inconclusive
    store.record({
      traceId: 'it_orphan_young',
      timestamp: nowMs - 15 * 60_000,
      sessionId: 'sess-orphan-young',
      agent: 'codex',
      ruleId: 'shadow_unverified_stop',
      category: 'immune_shadow',
      mode: 'shadow',
      evidence: { citedFactIds: [], summary: 'young orphan', affectedFiles: ['src/c.ts'] },
      counterfactual: { status: 'pending' },
      userFeedback: 'none',
    });
    store.record({
      traceId: 'it_orphan_old',
      timestamp: nowMs - 31 * 60_000,
      sessionId: 'sess-orphan-old',
      agent: 'codex',
      ruleId: 'shadow_unverified_stop',
      category: 'immune_shadow',
      mode: 'shadow',
      evidence: { citedFactIds: [], summary: 'old orphan', affectedFiles: ['src/d.ts'] },
      counterfactual: { status: 'pending' },
      userFeedback: 'none',
    });

    const factsBySessionId = new Map<string, readonly FactEvent[]>([
      ['sess-busy', []],
      ['sess-idle', []],
      [
        'sess-rec',
        [
          {
            id: 's-ok',
            parentId: null,
            ts: nowMs - 50_000,
            kind: 'action_started',
            callId: 'c-ok',
            tool: 'bash',
            category: 'verify',
            command: 'npm test',
          },
          {
            id: 'e-ok',
            parentId: 's-ok',
            ts: nowMs - 45_000,
            kind: 'action_finished',
            callId: 'c-ok',
            tool: 'bash',
            isError: false,
          },
        ],
      ],
    ]);

    const settled = coordinator.settleAgedPendingCounterfactuals({
      factsBySessionId,
      busySessionIds: new Set(['sess-busy']),
      nowMs,
    });

    expect(settled).toBe(2);
    expect(store.getById('it_busy_aged')?.counterfactual.status).toBe('pending');
    expect(store.getById('it_idle_aged')?.counterfactual.status).toBe('pending');
    expect(store.getById('it_idle_recovered')?.counterfactual.status).toBe('self_recovered');
    expect(store.getById('it_orphan_young')?.counterfactual.status).toBe('pending');
    expect(store.getById('it_orphan_old')?.counterfactual.status).toBe('inconclusive');
  });

  it('evaluates stream shadow_loop_breaker fallback incrementally and deduplicates against hook traces', () => {
    const dir = makeTempDir();
    const dbPath = join(dir, 'trace.db');
    const store = createImmuneTraceStore({ dbPath });
    const baseTs = 1_736_000_600_000;
    const coordinator = new ImmuneTraceCoordinator({
      store,
      now: () => baseTs + 30_000,
    });

    const facts: FactEvent[] = [
      {
        id: 'u1',
        parentId: null,
        ts: baseTs,
        kind: 'user_prompt',
        text: 'fix tests',
      },
      {
        id: 's1',
        parentId: 'u1',
        ts: baseTs + 1000,
        kind: 'action_started',
        callId: 'c1',
        tool: 'bash',
        category: 'verify',
        command: 'npx vitest run',
      },
      {
        id: 'f1',
        parentId: 's1',
        ts: baseTs + 2000,
        kind: 'action_finished',
        callId: 'c1',
        tool: 'bash',
        isError: true,
        errorSummary: 'TypeError: Cannot read properties of undefined',
      },
      {
        id: 's2',
        parentId: 'f1',
        ts: baseTs + 3000,
        kind: 'action_started',
        callId: 'c2',
        tool: 'bash',
        category: 'verify',
        command: 'npx vitest run',
      },
      {
        id: 'f2',
        parentId: 's2',
        ts: baseTs + 4000,
        kind: 'action_finished',
        callId: 'c2',
        tool: 'bash',
        isError: true,
        errorSummary: 'TypeError: Cannot read properties of undefined',
      },
    ];

    // 3 failures -> no trace yet (threshold is 4)
    const threeFailures: FactEvent[] = [
      ...facts,
      {
        id: 's3',
        parentId: 'f2',
        ts: baseTs + 5000,
        kind: 'action_started',
        callId: 'c3',
        tool: 'bash',
        category: 'verify',
        command: 'npx vitest run',
      },
      {
        id: 'f3',
        parentId: 's3',
        ts: baseTs + 6000,
        kind: 'action_finished',
        callId: 'c3',
        tool: 'bash',
        isError: true,
        errorSummary: 'TypeError: Cannot read properties of undefined',
      },
    ];
    const firstPass = coordinator.evaluateStreamShadowLoop({
      sessionId: 'sess-stream-pi',
      waveId: 'wave-1',
      agent: 'pi',
      projectKey: '/workspace/demo',
      facts: threeFailures,
      nowMs: baseTs + 6500,
    });
    expect(firstPass).toHaveLength(0);

    // 4th identical failure arrives in incremental update
    const updatedFacts: FactEvent[] = [
      ...threeFailures,
      {
        id: 's4',
        parentId: 'f3',
        ts: baseTs + 7000,
        kind: 'action_started',
        callId: 'c4',
        tool: 'bash',
        category: 'verify',
        command: 'npx vitest run',
      },
      {
        id: 'f4',
        parentId: 's4',
        ts: baseTs + 7500,
        kind: 'action_finished',
        callId: 'c4',
        tool: 'bash',
        isError: true,
        errorSummary: 'TypeError: Cannot read properties of undefined',
      },
    ];
    const secondPass = coordinator.evaluateStreamShadowLoop({
      sessionId: 'sess-stream-pi',
      waveId: 'wave-1',
      agent: 'pi',
      projectKey: '/workspace/demo',
      facts: updatedFacts,
      nowMs: baseTs + 8000,
    });
    expect(secondPass).toHaveLength(1);
    expect(secondPass[0]?.ruleId).toBe('shadow_loop_breaker');
    expect(secondPass[0]?.evidence.commandNormalized).toBe('npx vitest run');
    expect(store.listRecent({ sessionId: 'sess-stream-pi', ruleId: 'shadow_loop_breaker' })).toHaveLength(1);

    // Re-invoking with same facts does not re-emit
    const repeatPass = coordinator.evaluateStreamShadowLoop({
      sessionId: 'sess-stream-pi',
      waveId: 'wave-1',
      agent: 'pi',
      projectKey: '/workspace/demo',
      facts: updatedFacts,
      nowMs: baseTs + 9000,
    });
    expect(repeatPass).toHaveLength(0);

    // Hook-recorded shadow_loop_breaker trace within 5m deduplicates daemon stream trace
    const hookErr = 'ReferenceError: missingVar is not defined';
    const hookCmd = 'npm run check';
    const hookTrace: ImmuneTraceRecord = {
      traceId: 'it_hook_loop_1',
      timestamp: baseTs + 10_000,
      sessionId: 'sess-hook-dedup',
      agent: 'antigravity',
      ruleId: 'shadow_loop_breaker',
      category: 'immune_shadow',
      mode: 'shadow',
      evidence: {
        citedFactIds: ['h1', 'h2', 'h3'],
        summary: 'hook recorded loop',
        commandNormalized: secondPass[0]!.evidence.commandNormalized === 'npx vitest run' ? hookCmd : hookCmd,
        errorFingerprint: 'referenceerror: missingvar is not defined',
      },
      counterfactual: { status: 'pending' },
      userFeedback: 'none',
    };
    store.record(hookTrace);

    const hookStreamFacts: FactEvent[] = [
      { id: 'hs1', parentId: null, ts: baseTs + 1000, kind: 'action_started', callId: 'hc1', tool: 'run_command', category: 'verify', command: hookCmd },
      { id: 'hf1', parentId: 'hs1', ts: baseTs + 2000, kind: 'action_finished', callId: 'hc1', tool: 'run_command', isError: true, errorSummary: hookErr },
      { id: 'hs2', parentId: 'hf1', ts: baseTs + 3000, kind: 'action_started', callId: 'hc2', tool: 'run_command', category: 'verify', command: hookCmd },
      { id: 'hf2', parentId: 'hs2', ts: baseTs + 4000, kind: 'action_finished', callId: 'hc2', tool: 'run_command', isError: true, errorSummary: hookErr },
      { id: 'hs3', parentId: 'hf2', ts: baseTs + 5000, kind: 'action_started', callId: 'hc3', tool: 'run_command', category: 'verify', command: hookCmd },
      { id: 'hf3', parentId: 'hs3', ts: baseTs + 6000, kind: 'action_finished', callId: 'hc3', tool: 'run_command', isError: true, errorSummary: hookErr },
      { id: 'hs4', parentId: 'hf3', ts: baseTs + 7000, kind: 'action_started', callId: 'hc4', tool: 'run_command', category: 'verify', command: hookCmd },
      { id: 'hf4', parentId: 'hs4', ts: baseTs + 8000, kind: 'action_finished', callId: 'hc4', tool: 'run_command', isError: true, errorSummary: hookErr },
    ];
    const dedupedStream = coordinator.evaluateStreamShadowLoop({
      sessionId: 'sess-hook-dedup',
      agent: 'antigravity',
      facts: hookStreamFacts,
      nowMs: baseTs + 12_000,
    });
    expect(dedupedStream).toHaveLength(0);
    expect(store.listRecent({ sessionId: 'sess-hook-dedup', ruleId: 'shadow_loop_breaker' })).toHaveLength(1);
  });
});
