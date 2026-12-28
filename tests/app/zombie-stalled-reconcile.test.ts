import { afterEach, describe, expect, it, vi } from 'vitest';

import { IDLE_INACTIVE_AFTER_MS } from '../../src/app/daemon/session-helpers.js';
import { LiveDaemon } from '../../src/app/live-daemon.js';
import { evaluateCommandSlo } from '../../src/domain/command-slo.js';
import { SessionEngine } from '../../src/domain/index.js';
import type {
  Episode,
  FactEvent,
  SessionProjection,
  SessionSummary,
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
const CWD = '/Users/dev/zombie-reconcile-proj';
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
    userPrompt: '查找代码文件',
    startedAt: TS,
    endedAt: undefined,
    isRunning: true,
    dominantPhase: 'exploring',
    evidenceLevel: 'static_only',
    microSteps: [],
    episodeIds: ['ep-1'],
    representativeEpisodeId: 'ep-1',
    actionCount: 1,
    mutationCount: 0,
    verifyPassCount: 0,
    verifyFailCount: 0,
    probeCount: 0,
    toolsUsed: { find: 1 },
    touchedFiles: [],
    inspectedFiles: [],
    activeAlertCount: 0,
    contentHash: 'hash-1',
    ...overrides,
  };
}

function makeEpisode(overrides: Partial<Episode> = {}): Episode {
  return {
    id: 'ep-1',
    turnId: 'turn-1',
    index: 0,
    phase: 'exploring',
    startedAt: TS,
    endedAt: undefined,
    factIds: ['f1'],
    actionCount: 1,
    mutateCount: 0,
    verifyCount: 0,
    verifyPassCount: 0,
    verifyFailCount: 0,
    probeCount: 0,
    errorCount: 0,
    touchedFiles: [],
    inspectedFiles: [],
    summary: '正在 find',
    evidenceLevel: 'static_only',
    ...overrides,
  };
}

function makeProjection(overrides: Partial<SessionProjection> = {}): SessionProjection {
  return {
    sessionId: 'tra-1847',
    agentType: 'pi',
    cwd: CWD,
    lifecycleState: 'stalled',
    health: 'alert',
    currentTurnPrompt: '查找代码文件',
    episodes: [makeEpisode()],
    turns: [makeTurn()],
    alerts: [],
    annotations: [],
    summary: EMPTY_SUMMARY,
    pendingL2Triggers: [],
    ...overrides,
  };
}

describe('僵尸停滞与孤儿工具清理（LiveDaemon + WorkWave）', () => {
  it('初始回放超龄且未写 action_finished 的崩溃 JSONL 会话直接收口为 aborted/inactive，不触发 stalled，新事件追加后正常复活', async () => {
    const staleTs = TS;
    let now = staleTs + IDLE_INACTIVE_AFTER_MS + 5 * 60 * 1000; // 35m later (> IDLE_INACTIVE_AFTER_MS, < 45m eviction window)
    const trace = new RecordingTrace();
    const stalledNotices: string[] = [];

    const daemon = new LiveDaemon({
      ingestion: new NoopIngestion(),
      ipc: new MockIpc(),
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      traceRecorder: trace,
      onSessionStalled: (_snap, msg) => {
        stalledNotices.push(msg);
      },
      now: () => now,
    });
    await daemon.start();
    CLEANUP.push(() => daemon.stop());

    const crashEvents: FactEvent[] = [
      {
        kind: 'session_meta',
        id: 'm1',
        parentId: null,
        ts: staleTs,
        sessionId: 'tra-1847',
        cwd: CWD,
        agentType: 'pi',
      },
      {
        kind: 'user_prompt',
        id: 'u1',
        parentId: 'm1',
        ts: staleTs + 100,
        text: 'TRA-1847 查找仓库里的配置文件',
      },
      {
        kind: 'action_started',
        id: 'a1',
        parentId: 'u1',
        ts: staleTs + 500,
        callId: 'call-find-1',
        tool: 'bash',
        category: 'read',
        command: 'find . -name "*.json"',
      },
    ];

    daemon.handleBatch({
      sessionId: 'tra-1847',
      agentType: 'pi',
      cwd: CWD,
      sourcePath: '/tmp/tra-1847.jsonl',
      reset: true,
      events: crashEvents,
    });

    const replayed = daemon.getSnapshots().find((s) => s.sessionId === 'tra-1847');
    expect(replayed).toBeDefined();
    expect(replayed?.isActive).toBe(false);
    expect(replayed?.liveState).toBe('aborted');
    expect(replayed?.activeTool).toBeUndefined();
    expect(replayed?.stalledDiagnosis).toBeUndefined();
    expect(replayed?.waitingPrompt).toBeUndefined();

    // 即使跑多次 checkStalled()，也绝不能触发 stalled 告警
    daemon.checkStalled();
    daemon.checkStalled();
    expect(stalledNotices).toHaveLength(0);
    expect(trace.entries.filter((e) => e.event === 'stalled_triggered')).toHaveLength(0);
    const afterCheck = daemon.getSnapshots().find((s) => s.sessionId === 'tra-1847');
    expect(afterCheck?.isActive).toBe(false);
    expect(afterCheck?.liveState).toBe('aborted');
    expect(afterCheck?.activeTool).toBeUndefined();

    // 后续文件真的追加新事件（reset !== true）：立即恢复 isActive = true 与实时状态
    now += 1_000;
    daemon.handleBatch({
      sessionId: 'tra-1847',
      agentType: 'pi',
      cwd: CWD,
      sourcePath: '/tmp/tra-1847.jsonl',
      reset: false,
      events: [
        {
          kind: 'user_prompt',
          id: 'u2',
          parentId: 'a1',
          ts: now,
          text: '继续排查下一个问题',
        },
        {
          kind: 'action_started',
          id: 'a2',
          parentId: 'u2',
          ts: now + 50,
          callId: 'call-grep-2',
          tool: 'bash',
          category: 'read',
          command: 'rg foo src',
        },
      ],
    });

    const revived = daemon.getSnapshots().find((s) => s.sessionId === 'tra-1847');
    expect(revived?.isActive).toBe(true);
    expect(revived?.liveState).toBe('executing_tool');
    expect(revived?.activeTool?.callId).toBe('call-grep-2');
  });

  it('运行中标为 stalled 的会话超过 IDLE_INACTIVE_AFTER_MS 后收口为 aborted 并清空孤儿 activeTool 与 stalledDiagnosis', async () => {
    let now = TS;
    const trace = new RecordingTrace();
    const probePort: ProcessProbePort = {
      probeCommand: async () => ({ verdict: 'not_found' }),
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
      sessionId: 'pi-stalled-1',
      agentType: 'pi',
      cwd: CWD,
      events: [
        {
          kind: 'session_meta',
          id: 'm1',
          parentId: null,
          ts: now,
          sessionId: 'pi-stalled-1',
          cwd: CWD,
          agentType: 'pi',
        },
        {
          kind: 'user_prompt',
          id: 'u1',
          parentId: 'm1',
          ts: now + 100,
          text: '执行长查找',
        },
        {
          kind: 'action_started',
          id: 'a1',
          parentId: 'u1',
          ts: now + 200,
          callId: 'call-find-run',
          tool: 'bash',
          category: 'read',
          command: 'find / -name something',
        },
      ],
    });

    // 超过 command SLO（触发探针并进入 stalled）
    now = TS + 180_000;
    daemon.checkStalled();
    await Promise.resolve();
    await Promise.resolve();

    const stalledSnap = daemon.getSnapshots().find((s) => s.sessionId === 'pi-stalled-1');
    expect(stalledSnap?.liveState).toBe('stalled');
    expect(stalledSnap?.isActive).toBe(true);
    expect(stalledSnap?.activeTool?.callId).toBe('call-find-run');
    expect(stalledSnap?.stalledDiagnosis).toBeDefined();

    // 静默超过 IDLE_INACTIVE_AFTER_MS：watchdog 第 3 步必须收口为 aborted + 清空孤儿字段 + 记录 stalled_retired
    now = TS + 200 + IDLE_INACTIVE_AFTER_MS + 5_000;
    daemon.checkStalled();

    const retiredSnap = daemon.getSnapshots().find((s) => s.sessionId === 'pi-stalled-1');
    expect(retiredSnap?.isActive).toBe(false);
    expect(retiredSnap?.liveState).toBe('aborted');
    expect(retiredSnap?.activeTool).toBeUndefined();
    expect(retiredSnap?.stalledDiagnosis).toBeUndefined();
    const retiredTrace = trace.entries.find((e) => e.event === 'stalled_retired');
    expect(retiredTrace?.data).toMatchObject({
      sessionId: 'pi-stalled-1',
      reason: 'inactive_aborted',
    });
  });

  it('stalled 命令在自愈复检窗口内未超过 IDLE_INACTIVE_AFTER_MS 时维持 stalled，进程持续推进则自动自愈恢复 executing_tool', async () => {
    let now = TS;
    let healNow = false;
    const trace = new RecordingTrace();
    const probePort: ProcessProbePort = {
      probeCommand: async () =>
        healNow
          ? {
              verdict: 'running',
              pid: 8801,
              cpuPercent: 18,
              cpuTimeMs: 1_530,
              cpuTimeDeltaMs: 1_200,
              stdoutBytesDelta: 256,
            }
          : { verdict: 'waiting_io_or_input', blockingKind: 'disk_or_sleep', pid: 8801, cpuTimeMs: 330, cpuTimeDeltaMs: 0 },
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
      sessionId: 'pi-heal-reconcile',
      agentType: 'pi',
      cwd: CWD,
      events: [
        {
          kind: 'session_meta',
          id: 'm1',
          parentId: null,
          ts: now,
          sessionId: 'pi-heal-reconcile',
          cwd: CWD,
          agentType: 'pi',
        },
        {
          kind: 'user_prompt',
          id: 'u1',
          parentId: 'm1',
          ts: now + 100,
          text: '运行脚本',
        },
        {
          kind: 'action_started',
          id: 'a1',
          parentId: 'u1',
          ts: now + 200,
          callId: 'call-heal-1',
          tool: 'bash',
          category: 'other',
          command: 'python3 scripts/sync.py',
        },
      ],
    });

    // T2_script_net 的 disk_or_sleep 需越过 240s 地板并经 3 次连续停滞探针确认后才进入 stalled
    now = TS + 245_000;
    daemon.checkStalled();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(daemon.getSnapshots().find((s) => s.sessionId === 'pi-heal-reconcile')?.liveState).toBe('executing_tool');

    now = TS + 255_000;
    daemon.checkStalled();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(daemon.getSnapshots().find((s) => s.sessionId === 'pi-heal-reconcile')?.liveState).toBe('executing_tool');

    now = TS + 265_000;
    daemon.checkStalled();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(daemon.getSnapshots().find((s) => s.sessionId === 'pi-heal-reconcile')?.liveState).toBe('stalled');

    healNow = true;
    now = TS + 285_000;
    daemon.checkStalled();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    const healedSnap = daemon.getSnapshots().find((s) => s.sessionId === 'pi-heal-reconcile');
    expect(healedSnap?.liveState).toBe('executing_tool');
    expect(healedSnap?.stalledDiagnosis).toBeUndefined();
    expect(trace.entries.some((e) => e.event === 'stalled_healed')).toBe(true);
  });

  it('evaluateCommandStall 在 OS 探针返回 not_found 且静默超过 IDLE_INACTIVE_AFTER_MS 时直接收口为 aborted（排除 AGY 原生确认）', async () => {
    let now = TS;
    const trace = new RecordingTrace();
    const probePort: ProcessProbePort = {
      probeCommand: async () => ({ verdict: 'not_found' }),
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
      sessionId: 'pi-jump-stale',
      agentType: 'pi',
      cwd: CWD,
      events: [
        {
          kind: 'session_meta',
          id: 'm1',
          parentId: null,
          ts: now,
          sessionId: 'pi-jump-stale',
          cwd: CWD,
          agentType: 'pi',
        },
        {
          kind: 'user_prompt',
          id: 'u1',
          parentId: 'm1',
          ts: now + 100,
          text: '跑构建命令',
        },
        {
          kind: 'action_started',
          id: 'a1',
          parentId: 'u1',
          ts: now + 200,
          callId: 'call-cmd-stale',
          tool: 'bash',
          category: 'verify',
          command: 'npm test',
        },
      ],
    });

    // 时钟直接跨过 IDLE_INACTIVE_AFTER_MS（模拟休眠唤醒后直接进入 evaluateCommandStall）
    now = TS + 200 + IDLE_INACTIVE_AFTER_MS + 10_000;
    daemon.checkStalled();
    await Promise.resolve();
    await Promise.resolve();

    const snap = daemon.getSnapshots().find((s) => s.sessionId === 'pi-jump-stale');
    expect(snap?.liveState).toBe('aborted');
    expect(snap?.isActive).toBe(false);
    expect(snap?.activeTool).toBeUndefined();
    expect(snap?.stalledDiagnosis).toBeUndefined();
    expect(trace.entries.filter((e) => e.event === 'stalled_triggered')).toHaveLength(0);
    expect(
      trace.entries.find((e) => e.event === 'stalled_retired')?.data,
    ).toMatchObject({
      sessionId: 'pi-jump-stale',
      reason: 'probe_not_found_inactive_aborted',
    });
  });

  it('T3_build_test 死锁伴随 ~1% 定时器滴答 CPU（0 stdout / 0 pidChurn）越过 hardCeilingMs 后绝不每 20s 误自愈抖动', async () => {
    let now = TS;
    let probeCalls = 0;
    const trace = new RecordingTrace();
    const ipc = new MockIpc();
    const cmd = './scripts/test-all.sh';
    const slo = evaluateCommandSlo(cmd, CWD);
    const hardCeilingMs = slo.hardCeilingMs ?? Math.max(180_000, slo.effectiveTimeoutMs * 3);

    const probePort: ProcessProbePort = {
      probeCommand: async () => {
        probeCalls += 1;
        return {
          verdict: 'running',
          pid: 97250,
          cpuPercent: 0.0,
          cpuTimeMs: 1_000 + probeCalls * 280,
          cpuTimeDeltaMs: 280,
          stdoutBytesDelta: 0,
          pidChurn: false,
        };
      },
    };

    const daemon = new LiveDaemon({
      ingestion: new NoopIngestion(),
      ipc,
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      processProbe: probePort,
      traceRecorder: trace,
      now: () => now,
    });
    await daemon.start();
    CLEANUP.push(() => daemon.stop());
    const notifyStalledSpy = vi.spyOn(
      daemon as unknown as { notifySessionStalled: (record: unknown, summary: string) => void },
      'notifySessionStalled',
    );

    daemon.handleBatch({
      sessionId: 'pi-deadlock-trickle',
      agentType: 'pi',
      cwd: CWD,
      events: [
        {
          kind: 'session_meta',
          id: 'm1',
          parentId: null,
          ts: now,
          sessionId: 'pi-deadlock-trickle',
          cwd: CWD,
          agentType: 'pi',
        },
        {
          kind: 'user_prompt',
          id: 'u1',
          parentId: 'm1',
          ts: now + 100,
          text: '执行全量测试脚本',
        },
        {
          kind: 'action_started',
          id: 'a1',
          parentId: 'u1',
          ts: now + 200,
          callId: 'call-test-all',
          tool: 'bash',
          category: 'verify',
          command: cmd,
        },
      ],
    });

    // 跨过 hardCeilingMs，首次探针触发后进入 stalled
    now = TS + 200 + hardCeilingMs + 5_000;
    daemon.checkStalled();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    const stalledSnap = daemon.getSnapshots().find((s) => s.sessionId === 'pi-deadlock-trickle');
    expect(stalledSnap?.liveState).toBe('stalled');
    expect(stalledSnap?.stalledDiagnosis?.actionability).toBe('action_required');
    expect(
      trace.entries.filter(
        (e) => e.event === 'stalled_triggered' && e.data?.sessionId === 'pi-deadlock-trickle',
      ),
    ).toHaveLength(1);
    expect(notifyStalledSpy).toHaveBeenCalledTimes(1);

    // 连续 3 次 20s 复检：即使每次有 280ms 定时器滴答 CPU 增量，也绝不触发 stalled_healed
    for (let i = 1; i <= 3; i += 1) {
      now += 20_000;
      daemon.checkStalled();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      const snap = daemon.getSnapshots().find((s) => s.sessionId === 'pi-deadlock-trickle');
      expect(snap?.liveState).toBe('stalled');
      expect(snap?.stalledDiagnosis).toBeDefined();
    }

    expect(trace.entries.filter((e) => e.event === 'stalled_healed')).toHaveLength(0);
    expect(probeCalls).toBeGreaterThanOrEqual(4);
  });

  it('已确认存活的 stalled OS 进程超过 30m IDLE_INACTIVE_AFTER_MS 仍保持 stalled，进程消失返回 not_found 后立即收口为 aborted', async () => {
    let now = TS;
    let processAlive = true;
    const trace = new RecordingTrace();
    const probePort: ProcessProbePort = {
      probeCommand: async () =>
        processAlive
          ? {
              verdict: 'waiting_io_or_input',
              blockingKind: 'disk_or_sleep',
              pid: 7465,
              cpuPercent: 0.0,
              cpuTimeMs: 500,
              cpuTimeDeltaMs: 0,
            }
          : { verdict: 'not_found' },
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
      sessionId: 'pi-live-stalled-30m',
      agentType: 'pi',
      cwd: CWD,
      events: [
        {
          kind: 'session_meta',
          id: 'm1',
          parentId: null,
          ts: now,
          sessionId: 'pi-live-stalled-30m',
          cwd: CWD,
          agentType: 'pi',
        },
        {
          kind: 'user_prompt',
          id: 'u1',
          parentId: 'm1',
          ts: now + 100,
          text: '运行阻塞脚本',
        },
        {
          kind: 'action_started',
          id: 'a1',
          parentId: 'u1',
          ts: now + 200,
          callId: 'call-live-deadlock',
          tool: 'bash',
          category: 'other',
          command: 'python3 scripts/sync.py',
        },
      ],
    });

    // T2_script_net 的 disk_or_sleep 越过 240s 地板并经 3 次连续探针确认后进入 stalled
    now = TS + 245_000;
    daemon.checkStalled();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    now = TS + 255_000;
    daemon.checkStalled();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    now = TS + 265_000;
    daemon.checkStalled();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(daemon.getSnapshots().find((s) => s.sessionId === 'pi-live-stalled-30m')?.liveState).toBe('stalled');

    // 推进超过 IDLE_INACTIVE_AFTER_MS + 10m：进程仍存活，必须保持 stalled 且 isActive === true
    now = TS + 200 + IDLE_INACTIVE_AFTER_MS + 10 * 60 * 1000;
    daemon.checkStalled();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    const stillAliveSnap = daemon.getSnapshots().find((s) => s.sessionId === 'pi-live-stalled-30m');
    expect(stillAliveSnap?.liveState).toBe('stalled');
    expect(stillAliveSnap?.isActive).toBe(true);
    expect(trace.entries.filter((e) => e.event === 'stalled_retired')).toHaveLength(0);

    // 进程被杀，探针返回 not_found：下一次 checkStalled() 立即收口为 aborted
    processAlive = false;
    now += 20_000;
    daemon.checkStalled();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();

    const retiredSnap = daemon.getSnapshots().find((s) => s.sessionId === 'pi-live-stalled-30m');
    expect(retiredSnap?.liveState).toBe('aborted');
    expect(retiredSnap?.isActive).toBe(false);
    expect(retiredSnap?.activeTool).toBeUndefined();
    expect(retiredSnap?.stalledDiagnosis).toBeUndefined();
    expect(
      trace.entries.find((e) => e.event === 'stalled_retired')?.data,
    ).toMatchObject({
      sessionId: 'pi-live-stalled-30m',
      reason: 'probe_not_found_inactive_aborted',
    });
  });

  it('WorkWave 对已失活历史波次（isActive: false）绝不挂出 stalled 红框，活跃 stalled 仍正常告警', () => {
    const inactiveSession: WorkWaveSessionInput = {
      sessionId: 'tra-1847-inactive',
      agentType: 'pi',
      cwd: CWD,
      projectName: 'zombie-reconcile-proj',
      isActive: false,
      liveState: 'stalled',
      lastActivityAt: TS,
      headline: '正在 bash · find .',
      activeTool: {
        toolName: 'bash',
        startedAt: TS,
        detail: 'find .',
      },
      stalledDiagnosis: {
        commandKey: 'find',
        tier: 'fast',
        elapsedMs: 78 * 60 * 1000,
        effectiveTimeoutMs: 60_000,
        antiPatterns: [],
        diagnosisHeadline: 'find 响应停滞 78m',
        steeringPrompt: '请中止命令',
      },
      projection: makeProjection({
        sessionId: 'tra-1847-inactive',
        lifecycleState: 'stalled',
        turns: [
          makeTurn({
            isRunning: true,
            endedAt: undefined,
            activeGuardrail: {
              code: 'stalled',
              severity: 'red',
              proactiveBanner: true,
              reason: 'find 响应停滞 78m',
              steeringPrompt: '请中止命令',
            },
          }),
        ],
      }),
    };

    const inactiveWorkspace = buildWorkspaceSummaries([inactiveSession], {
      nowMs: TS + 78 * 60 * 1000,
    })[0]!;
    const inactiveWave = inactiveWorkspace.waves[0]!;
    expect(inactiveWave.isRunning).toBe(false);
    expect(inactiveWave.activeGuardrail).toBeUndefined();
    expect(inactiveWave.activeAlertBanner).toBeUndefined();
    expect(inactiveWave.steeringGuidance).toBeUndefined();
    expect(inactiveWave.health).toBe('healthy');

    // 对照组：活跃的 stalled 会话仍正常挂出 stalled 红框
    const activeStalledSession: WorkWaveSessionInput = {
      ...inactiveSession,
      sessionId: 'tra-1847-active',
      isActive: true,
      projection: makeProjection({
        sessionId: 'tra-1847-active',
        lifecycleState: 'stalled',
        turns: inactiveSession.projection.turns,
      }),
    };
    const activeWorkspace = buildWorkspaceSummaries([activeStalledSession], {
      nowMs: TS + 5 * 60 * 1000,
    })[0]!;
    const activeWave = activeWorkspace.waves[0]!;
    expect(activeWave.activeGuardrail?.code).toBe('stalled');
    expect(activeWave.activeAlertBanner).toContain('响应停滞');
    expect(activeWave.health).toBe('alert');
  });
});
