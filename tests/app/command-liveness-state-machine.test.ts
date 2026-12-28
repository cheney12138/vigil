import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import agentPulseBeacon from '../../extensions/pi/agent-pulse-beacon.js';
import { LiveDaemon } from '../../src/app/live-daemon.js';
import { SessionEngine } from '../../src/domain/index.js';
import type {
  FactEvent,
  ProcessProbeResult,
  ProcessProbeSample,
} from '../../src/domain/types.js';
import type {
  IpcServerHandlers,
  IpcServerMessage,
  IpcServerPort,
  L2DiagnosisRequest,
  LiveFactsBatch,
  LiveIngestionPort,
  SemanticAnnotation,
  SemanticDiagnoserPort,
  TraceRecorderPort,
} from '../../src/ports/index.js';

const TS = 1_736_100_000_000;
const CWD = '/Users/dev/liveness-fsm-proj';
const CLEANUP: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.useRealTimers();
  delete process.env.AGENT_PULSE_SOCKET_PATH;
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

function commandBatch(
  sessionId: string,
  command: string,
  ts = TS,
  cwd = CWD,
): LiveFactsBatch {
  const events: FactEvent[] = [
    {
      kind: 'session_meta',
      id: `${sessionId}-m1`,
      parentId: null,
      ts,
      sessionId,
      cwd,
      agentType: 'pi',
    },
    {
      kind: 'user_prompt',
      id: `${sessionId}-u1`,
      parentId: `${sessionId}-m1`,
      ts: ts + 100,
      text: '执行命令并监控活性',
    },
    {
      kind: 'action_started',
      id: `${sessionId}-a1`,
      parentId: `${sessionId}-u1`,
      ts: ts + 200,
      callId: `call-${sessionId}`,
      tool: 'bash',
      category: 'other',
      command,
    },
  ];
  return {
    sessionId,
    agentType: 'pi',
    cwd,
    sourcePath: `/tmp/${sessionId}.jsonl`,
    events,
    warnings: [],
  };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe('三段式命令活性状态机（S0 → S1 → S2）与红警自愈', () => {
  it('1) 慢网调编排脚本（python3 fedo_prepare.py）在 network_established 下驻留 S1，增量进展续期，超 180s/hardCeilingMs 才升 S2', async () => {
    let now = TS;
    const probeInputs: Array<{
      commandKey: string;
      hostPid?: number;
      previousSample?: ProcessProbeSample;
    }> = [];
    const responses: ProcessProbeResult[] = [
      // t = +65s: 首次探针 ESTABLISHED 等待网调响应
      {
        verdict: 'waiting_io_or_input',
        blockingKind: 'network_established',
        pid: 4100,
        cpuTimeMs: 320,
        socketSignature: 'tcp:10.0.0.1:443:ESTABLISHED',
      },
      // t = +85s: 出现增量推进 (cpuTimeDeltaMs >= 20, socketChurn: true)
      {
        verdict: 'waiting_io_or_input',
        blockingKind: 'network_established',
        pid: 4100,
        cpuTimeMs: 355,
        cpuTimeDeltaMs: 35,
        socketSignature: 'tcp:10.0.0.2:443:ESTABLISHED',
        socketChurn: true,
      },
      // t = +105s: 换新连接进入静默等待
      {
        verdict: 'waiting_io_or_input',
        blockingKind: 'network_established',
        pid: 4100,
        cpuTimeMs: 355,
        cpuTimeDeltaMs: 0,
        socketSignature: 'tcp:10.0.0.2:443:ESTABLISHED',
        socketChurn: false,
      },
      // t = +245s: 超过 hardCeilingMs (240s) 仍停滞 -> 升级 S2
      {
        verdict: 'waiting_io_or_input',
        blockingKind: 'network_established',
        pid: 4100,
        cpuTimeMs: 355,
        cpuTimeDeltaMs: 0,
        socketSignature: 'tcp:10.0.0.2:443:ESTABLISHED',
        socketChurn: false,
      },
    ];
    let idx = 0;
    const trace = new RecordingTrace();

    const daemon = new LiveDaemon({
      ingestion: new NoopIngestion(),
      ipc: new MockIpc(),
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      traceRecorder: trace,
      processProbe: {
        async probeCommand(input) {
          probeInputs.push({
            commandKey: input.commandKey,
            ...(input.hostPid === undefined ? {} : { hostPid: input.hostPid }),
            ...(input.previousSample === undefined ? {} : { previousSample: input.previousSample }),
          });
          return responses[idx++] ?? { verdict: 'waiting_io_or_input', blockingKind: 'network_established' };
        },
      },
      isPidAlive: () => true,
      now: () => now,
    });
    await daemon.start();
    CLEANUP.push(() => daemon.stop());

    // 先通过 beacon 注入 hostPid 与 tool_start（真实 Pi 扩展链路）
    daemon.handleBeacon({
      kind: 'session_start',
      agentType: 'pi',
      sessionId: 'fedo-1',
      sessionPath: '/tmp/fedo-1.jsonl',
      cwd: CWD,
      ts: TS,
      terminal: { hostPid: 9876 },
    });
    daemon.handleBatch(commandBatch('fedo-1', 'python3 fedo_prepare.py', TS));
    daemon.handleBeacon({
      kind: 'tool_start',
      agentType: 'pi',
      sessionId: 'fedo-1',
      sessionPath: '/tmp/fedo-1.jsonl',
      cwd: CWD,
      toolName: 'bash',
      toolCallId: 'call-fedo-1',
      commandSnippet: 'python3 fedo_prepare.py',
      ts: TS + 200,
    });

    // 超 60s（T2_script_net）-> 首次探针返回 network_established -> 驻留 S1 executing_tool
    now = TS + 65_000;
    daemon.checkStalled();
    await flushMicrotasks();

    expect(probeInputs).toHaveLength(1);
    expect(probeInputs[0]?.hostPid).toBe(9876);
    expect(probeInputs[0]?.previousSample).toBeUndefined();
    expect(daemon.getSnapshots().find((s) => s.sessionId === 'fedo-1')?.liveState).toBe('executing_tool');
    expect(trace.entries.filter((e) => e.event === 'stalled_triggered')).toHaveLength(0);

    // +20s 后再次巡检：携带 previousSample 且返回增量进展 -> 保持 executing_tool
    now = TS + 85_000;
    daemon.checkStalled();
    await flushMicrotasks();

    expect(probeInputs).toHaveLength(2);
    expect(probeInputs[1]?.previousSample).toMatchObject({
      pid: 4100,
      cpuTimeMs: 320,
      socketSignature: 'tcp:10.0.0.1:443:ESTABLISHED',
    });
    expect(daemon.getSnapshots().find((s) => s.sessionId === 'fedo-1')?.liveState).toBe('executing_tool');

    // +20s 后再次巡检：仍停留在 executing_tool
    now = TS + 105_000;
    daemon.checkStalled();
    await flushMicrotasks();
    expect(daemon.getSnapshots().find((s) => s.sessionId === 'fedo-1')?.liveState).toBe('executing_tool');

    // 超过 hardCeilingMs (240s) -> 升级为 suspect_amber（保持 executing_tool，不置 stalled 红警）
    now = TS + 245_000;
    daemon.checkStalled();
    await flushMicrotasks();

    const amberSnap = daemon.getSnapshots().find((s) => s.sessionId === 'fedo-1');
    expect(amberSnap?.liveState).toBe('executing_tool');
    expect(amberSnap?.stalledDiagnosis?.severity).toBe('suspect_amber');
    expect(trace.entries.filter((e) => e.event === 'stalled_triggered')).toHaveLength(1);
  });

  it('2a) 真挂起三次核验与时间下限：disk_or_sleep 需满足 >=3 次核验及 tierFloorMs 才升 hard_stuck_red', async () => {
    let now = TS;
    const responses: ProcessProbeResult[] = [
      { verdict: 'waiting_io_or_input', blockingKind: 'disk_or_sleep', pid: 5201, cpuTimeMs: 120 },
      {
        verdict: 'waiting_io_or_input',
        blockingKind: 'disk_or_sleep',
        pid: 5201,
        cpuTimeMs: 120,
        cpuTimeDeltaMs: 0,
      },
      {
        verdict: 'waiting_io_or_input',
        blockingKind: 'disk_or_sleep',
        pid: 5201,
        cpuTimeMs: 120,
        cpuTimeDeltaMs: 0,
      },
    ];
    let callCount = 0;

    const daemon = new LiveDaemon({
      ingestion: new NoopIngestion(),
      ipc: new MockIpc(),
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      processProbe: {
        async probeCommand() {
          const res = responses[callCount] ?? responses[responses.length - 1]!;
          callCount += 1;
          return res;
        },
      },
      now: () => now,
    });
    await daemon.start();
    CLEANUP.push(() => daemon.stop());

    daemon.handleBatch(commandBatch('sleep-stuck', 'python3 scripts/hang.py', TS));

    // t = +65s：首次探针 disk_or_sleep -> 进入 verifying，绝不直接标红
    now = TS + 65_000;
    daemon.checkStalled();
    await flushMicrotasks();
    expect(callCount).toBe(1);
    expect(daemon.getSnapshots().find((s) => s.sessionId === 'sleep-stuck')?.liveState).toBe(
      'executing_tool',
    );

    // 未满 5s（+2s）再次 checkStalled：不得绕过 5s 二次核验
    now = TS + 67_000;
    daemon.checkStalled();
    await flushMicrotasks();
    expect(callCount).toBe(1);
    expect(daemon.getSnapshots().find((s) => s.sessionId === 'sleep-stuck')?.liveState).toBe(
      'executing_tool',
    );

    // 第 2 次探针仍未满 3 次 -> 继续 verifying
    now = TS + 70_000;
    daemon.checkStalled();
    await flushMicrotasks();
    expect(callCount).toBe(2);
    expect(daemon.getSnapshots().find((s) => s.sessionId === 'sleep-stuck')?.liveState).toBe(
      'executing_tool',
    );

    // 第 3 次探针且达到 T2 昏迷下限 (240s) -> 升级 hard_stuck_red stalled
    now = TS + 245_000;
    daemon.checkStalled();
    await flushMicrotasks();
    expect(callCount).toBe(3);
    const snap = daemon.getSnapshots().find((s) => s.sessionId === 'sleep-stuck');
    expect(snap?.liveState).toBe('stalled');
    expect(snap?.stalledDiagnosis?.probeVerdict).toBe('waiting_io_or_input');
    expect(snap?.stalledDiagnosis?.severity).toBe('hard_stuck_red');
  });

  it('2b) 二次核验期间若出现 cpuTimeDeltaMs: 40，立即退回 executing_tool 不告警', async () => {
    let now = TS;
    const responses: ProcessProbeResult[] = [
      { verdict: 'waiting_io_or_input', blockingKind: 'disk_or_sleep', pid: 5202, cpuTimeMs: 200 },
      {
        verdict: 'waiting_io_or_input',
        blockingKind: 'disk_or_sleep',
        pid: 5202,
        cpuTimeMs: 240,
        cpuTimeDeltaMs: 40,
      },
    ];
    let callCount = 0;

    const daemon = new LiveDaemon({
      ingestion: new NoopIngestion(),
      ipc: new MockIpc(),
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      processProbe: {
        async probeCommand() {
          const res = responses[callCount] ?? responses[responses.length - 1]!;
          callCount += 1;
          return res;
        },
      },
      now: () => now,
    });
    await daemon.start();
    CLEANUP.push(() => daemon.stop());

    daemon.handleBatch(commandBatch('sleep-recover', 'python3 scripts/slow_step.py', TS));

    now = TS + 65_000;
    daemon.checkStalled();
    await flushMicrotasks();
    expect(daemon.getSnapshots().find((s) => s.sessionId === 'sleep-recover')?.liveState).toBe(
      'executing_tool',
    );

    now = TS + 70_000;
    daemon.checkStalled();
    await flushMicrotasks();
    expect(callCount).toBe(2);
    const snap = daemon.getSnapshots().find((s) => s.sessionId === 'sleep-recover');
    expect(snap?.liveState).toBe('executing_tool');
    expect(snap?.stalledDiagnosis).toBeUndefined();
  });

  it('2c) network_syn_or_halfclose 持续 >= 15s 后升级 S2 stalled', async () => {
    let now = TS;
    const daemon = new LiveDaemon({
      ingestion: new NoopIngestion(),
      ipc: new MockIpc(),
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      processProbe: {
        async probeCommand() {
          return {
            verdict: 'waiting_io_or_input',
            blockingKind: 'network_syn_or_halfclose',
            pid: 5300,
            cpuTimeMs: 10,
            cpuTimeDeltaMs: 0,
          };
        },
      },
      now: () => now,
    });
    await daemon.start();
    CLEANUP.push(() => daemon.stop());

    daemon.handleBatch(commandBatch('syn-hang', 'python3 scripts/rpc.py', TS));

    now = TS + 65_000;
    daemon.checkStalled();
    await flushMicrotasks();
    expect(daemon.getSnapshots().find((s) => s.sessionId === 'syn-hang')?.liveState).toBe(
      'executing_tool',
    );

    now = TS + 70_000;
    daemon.checkStalled();
    await flushMicrotasks();
    expect(daemon.getSnapshots().find((s) => s.sessionId === 'syn-hang')?.liveState).toBe(
      'executing_tool',
    );

    now = TS + 80_000;
    daemon.checkStalled();
    await flushMicrotasks();
    expect(daemon.getSnapshots().find((s) => s.sessionId === 'syn-hang')?.liveState).toBe('stalled');
  });

  it('3) grep -r 失控扫盘：running 状态视为 healthy，不误报死锁', async () => {
    let now = TS;
    const daemon = new LiveDaemon({
      ingestion: new NoopIngestion(),
      ipc: new MockIpc(),
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      processProbe: {
        async probeCommand() {
          return {
            verdict: 'running',
            pid: 6100,
            cpuPercent: 35,
            cpuTimeMs: 12_000,
            state: 'R',
            detail: 'grep -r needle . · CPU 35%',
          };
        },
      },
      now: () => now,
    });
    await daemon.start();
    CLEANUP.push(() => daemon.stop());

    daemon.handleBatch(commandBatch('grep-runaway', 'grep -r needle .', TS));

    // 新四态模型：只要进程仍在 running，不强制标红 stalled
    now = TS + 26_500;
    daemon.checkStalled();
    await flushMicrotasks();

    const snap = daemon.getSnapshots().find((s) => s.sessionId === 'grep-runaway');
    expect(snap?.liveState).toBe('executing_tool');
    expect(snap?.stalledDiagnosis).toBeUndefined();
  });

  it('4) 红警自动自愈 (stalled_healed) 与 H1 单核满载反例隔离', async () => {
    let now = TS;
    let healthyPhase: 'stuck' | 'healed' = 'stuck';
    const trace = new RecordingTrace();

    const daemon = new LiveDaemon({
      ingestion: new NoopIngestion(),
      ipc: new MockIpc(),
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      traceRecorder: trace,
      processProbe: {
        async probeCommand(input) {
          if (input.commandKey === 'grep') {
            return {
              verdict: 'single_core_high_cpu',
              pid: 7002,
              cpuPercent: 98,
              totalSubtreeCpuPercent: 98,
              activeWorkersCount: 1,
              cpuTimeMs: healthyPhase === 'stuck' ? 10_000 : 12_000,
              cpuTimeDeltaMs: healthyPhase === 'stuck' ? 0 : 2_000,
              pidChurn: false,
              stdoutBytesDelta: 0,
            };
          }
          if (healthyPhase === 'stuck') {
            return {
              verdict: 'waiting_io_or_input',
              blockingKind: 'disk_or_sleep',
              pid: 7001,
              cpuTimeMs: 500,
              cpuTimeDeltaMs: 0,
            };
          }
          return {
            verdict: 'running',
            pid: 7001,
            cpuPercent: 25,
            cpuTimeMs: 580,
            cpuTimeDeltaMs: 80,
          };
        },
      },
      now: () => now,
    });
    await daemon.start();
    CLEANUP.push(() => daemon.stop());

    daemon.handleBatch(commandBatch('heal-ok', 'python3 scripts/pipeline.py', TS, `${CWD}/proj-a`));
    daemon.handleBatch(commandBatch('heal-grep-no', 'grep -r pattern .', TS, `${CWD}/proj-b`));

    // t = +46s & +52s: H1 grep -r 单核 98% 无推进连续 2 次核验且 >=45s -> 进 stalled
    now = TS + 46_000;
    daemon.checkStalled();
    await flushMicrotasks();
    expect(daemon.getSnapshots().find((s) => s.sessionId === 'heal-grep-no')?.liveState).toBe('executing_tool');

    now = TS + 52_000;
    daemon.checkStalled();
    await flushMicrotasks();
    expect(daemon.getSnapshots().find((s) => s.sessionId === 'heal-grep-no')?.liveState).toBe('stalled');

    // heal-ok: 3 次 disk_or_sleep 核验且达到 T2 240s 下限 -> 进 stalled
    now = TS + 65_000;
    daemon.checkStalled();
    await flushMicrotasks();
    now = TS + 70_000;
    daemon.checkStalled();
    await flushMicrotasks();
    expect(daemon.getSnapshots().find((s) => s.sessionId === 'heal-ok')?.liveState).toBe('executing_tool');

    now = TS + 245_000;
    daemon.checkStalled();
    await flushMicrotasks();
    expect(daemon.getSnapshots().find((s) => s.sessionId === 'heal-ok')?.liveState).toBe('stalled');

    // 15s 后 heal-ok 恢复推进 -> 自动自愈；H1 grep -r 单核无新输出 -> 绝不自愈
    healthyPhase = 'healed';
    now = TS + 260_000;
    daemon.checkStalled();
    await flushMicrotasks();

    const healedSnap = daemon.getSnapshots().find((s) => s.sessionId === 'heal-ok');
    expect(healedSnap?.liveState).toBe('executing_tool');
    expect(healedSnap?.stalledDiagnosis).toBeUndefined();

    const grepSnap = daemon.getSnapshots().find((s) => s.sessionId === 'heal-grep-no');
    expect(grepSnap?.liveState).toBe('stalled');
    expect(grepSnap?.stalledDiagnosis).toBeDefined();

    const healedTraces = trace.entries.filter((e) => e.event === 'stalled_healed');
    expect(healedTraces).toHaveLength(1);
    expect(healedTraces[0]?.data).toMatchObject({
      sessionId: 'heal-ok',
      reason: 'probe_progress_resumed',
      cpuTimeDeltaMs: 80,
    });
  });

  it('5) Pi tool_execution_update 5s 节流心跳刷新 lastActivityAt 且保留 activeTool.startedAt 与 detail', async () => {
    let now = TS;
    const sockDir = mkdtempSync(join(tmpdir(), 'vigil-pi-hb-'));
    const sockPath = join(sockDir, 'daemon.sock');
    const receivedBeacons: Array<Record<string, unknown>> = [];
    const server = createServer((conn) => {
      let buf = '';
      conn.setEncoding('utf8');
      conn.on('data', (chunk: string) => {
        buf += chunk;
        let idx = buf.indexOf('\n');
        while (idx >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (line.length > 0) {
            const parsed = JSON.parse(line) as { type?: string; event?: Record<string, unknown> };
            if (parsed.type === 'beacon' && parsed.event !== undefined) {
              receivedBeacons.push(parsed.event);
            }
          }
          idx = buf.indexOf('\n');
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(sockPath, resolve));
    CLEANUP.push(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(sockDir, { recursive: true, force: true });
    });

    process.env.AGENT_PULSE_SOCKET_PATH = sockPath;
    const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
    const pi = {
      on(name: string, handler: (event: unknown, ctx: unknown) => unknown) {
        handlers.set(name, handler);
      },
    };
    agentPulseBeacon(pi, { now: () => now });

    const updateHandler = handlers.get('tool_execution_update');
    const startHandler = handlers.get('tool_execution_start');
    const endHandler = handlers.get('tool_execution_end');
    expect(updateHandler).toBeDefined();

    const ctx = {
      sessionManager: {
        getSessionId: () => 'pi-stream-1',
        getSessionFile: () => '/tmp/pi-stream-1.jsonl',
        getCwd: () => CWD,
      },
    };

    const waitForCount = async (target: number): Promise<void> => {
      for (let i = 0; i < 40 && receivedBeacons.length < target; i += 1) {
        await new Promise((r) => setTimeout(r, 15));
      }
    };

    await startHandler?.(
      { toolName: 'bash', toolCallId: 'call-stream-1', args: { command: 'python3 fedo_prepare.py' } },
      ctx,
    );
    await waitForCount(1);
    expect(receivedBeacons).toHaveLength(1);

    // 无增量输出 -> 跳过
    now = TS + 6_000;
    updateHandler?.({ toolName: 'bash', toolCallId: 'call-stream-1', partialResult: { content: [] } }, ctx);
    // 有增量输出但 <5s（相对于 TS）-> 节流跳过
    now = TS + 3_000;
    updateHandler?.(
      { toolName: 'bash', toolCallId: 'call-stream-1', partialResult: { content: [{ text: 'step 1\n' }] } },
      ctx,
    );
    await new Promise((r) => setTimeout(r, 40));
    expect(receivedBeacons).toHaveLength(1);

    // >=5s 且有增量输出 -> 发送轻量 tool_start 心跳
    now = TS + 5_500;
    updateHandler?.(
      { toolName: 'bash', toolCallId: 'call-stream-1', partialResult: { content: [{ text: 'step 2\n' }] } },
      ctx,
    );
    await waitForCount(2);
    expect(receivedBeacons).toHaveLength(2);
    expect(receivedBeacons[1]).toMatchObject({
      kind: 'tool_start',
      toolName: 'bash',
      toolCallId: 'call-stream-1',
      commandSnippet: 'python3 fedo_prepare.py',
    });

    // <5s 再次增量输出 -> 再次节流跳过
    now = TS + 8_000;
    updateHandler?.(
      { toolName: 'bash', toolCallId: 'call-stream-1', partialResult: { content: [{ text: 'step 3\n' }] } },
      ctx,
    );
    await new Promise((r) => setTimeout(r, 40));
    expect(receivedBeacons).toHaveLength(2);

    await endHandler?.({ toolName: 'bash', toolCallId: 'call-stream-1', isError: false }, ctx);
    await waitForCount(3);
    expect(receivedBeacons[2]).toMatchObject({
      kind: 'tool_end',
      toolCallId: 'call-stream-1',
    });

    // 验证 LiveDaemon 消费重复 tool_start 心跳时刷新 lastActivityAt 且保留 startedAt 与 detail
    const daemon = new LiveDaemon({
      ingestion: new NoopIngestion(),
      ipc: new MockIpc(),
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      now: () => now,
    });
    await daemon.start();
    CLEANUP.push(() => daemon.stop());

    daemon.handleBeacon({
      kind: 'tool_start',
      agentType: 'pi',
      sessionId: 'pi-stream-1',
      cwd: CWD,
      toolName: 'bash',
      toolCallId: 'call-stream-1',
      commandSnippet: 'python3 fedo_prepare.py',
      ts: TS,
    });
    daemon.handleBeacon({
      kind: 'tool_start',
      agentType: 'pi',
      sessionId: 'pi-stream-1',
      cwd: CWD,
      toolName: 'bash',
      toolCallId: 'call-stream-1',
      ts: TS + 6_000,
    });

    const snap = daemon.getSnapshots().find((s) => s.sessionId === 'pi-stream-1');
    expect(snap?.lastActivityAt).toBe(TS + 6_000);
    expect(snap?.activeTool?.startedAt).toBe(TS);
    expect(snap?.activeTool?.detail).toBe('python3 fedo_prepare.py');
    expect(snap?.liveState).toBe('executing_tool');
  });
});
