import { mkdtemp, rm } from 'node:fs/promises';
import { createConnection } from 'node:net';
import type { Socket } from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { UnixSocketClient } from '../../src/adapters/ipc/unix-socket-client.js';
import { UnixSocketServer } from '../../src/adapters/ipc/unix-socket-server.js';
import { InteractionBroker } from '../../src/app/daemon/interaction-broker.js';
import type { SessionRecord } from '../../src/app/daemon/session-helpers.js';
import { LiveDaemon } from '../../src/app/live-daemon.js';
import { SessionEngine } from '../../src/domain/index.js';
import type { ProcessProbeResult } from '../../src/domain/types.js';
import type {
  InteractionRequest,
  InteractionResponse,
  IpcServerHandlers,
  IpcServerMessage,
  IpcServerPort,
  L2DiagnosisRequest,
  LiveFactsBatch,
  LiveIngestionPort,
  ProcessProbePort,
  SemanticAnnotation,
  SemanticDiagnoserPort,
} from '../../src/ports/index.js';

const TS = 1_735_000_000_000;
const CWD = '/Users/dev/vigil-p1-proj';
const CLEANUP: Array<() => Promise<void> | void> = [];
const TEMP_DIRS: string[] = [];

afterEach(async () => {
  vi.useRealTimers();
  for (const fn of CLEANUP.splice(0).reverse()) {
    try {
      await fn();
    } catch {
      /* 清理失败不掩盖真实断言 */
    }
  }
  for (const dir of TEMP_DIRS.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor<T>(
  probe: () => T | undefined | null | false,
  label: string,
  timeoutMs = 4000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value) return value;
    if (Date.now() > deadline) {
      throw new Error(`等待「${label}」超时（${timeoutMs}ms）`);
    }
    await delay(15);
  }
}

async function tempSocketPath(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'vigil-p1-'));
  TEMP_DIRS.push(dir);
  return path.join(dir, 'pulse.sock');
}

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
  subscriberCount = 1;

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
    return this.subscriberCount;
  }
}

function makeRecord(overrides: Partial<SessionRecord> = {}): SessionRecord {
  const sessionId = overrides.sessionId ?? 'sess-1';
  const key = overrides.key ?? `claude-code:${sessionId}`;
  return {
    key,
    sessionId,
    aliases: new Set([sessionId]),
    agentType: 'claude-code',
    cwd: CWD,
    projectName: 'vigil-p1-proj',
    isActive: true,
    lastActivityAt: TS,
    liveState: 'executing_tool',
    activeToolFromFacts: false,
    pendingToolCalls: new Map(),
    beaconDriven: false,
    engine: new SessionEngine(),
    facts: [],
    diagnosedEpisodes: new Set(),
    diagnosedTurnSignatures: new Set(),
    autoDiagnosedAlertKeys: new Set(),
    previewedRunningTurns: new Set(),
    inFlightEpisodes: new Set(),
    l2Issued: 0,
    draining: false,
    ...overrides,
  };
}

function makePermission(overrides: Partial<InteractionRequest> = {}): InteractionRequest {
  return {
    requestId: 'req-perm-1',
    kind: 'permission',
    agentType: 'claude-code',
    sessionId: 'sess-1',
    cwd: CWD,
    projectName: 'vigil-p1-proj',
    toolName: 'Bash',
    command: 'npm test',
    reason: '需要确认命令执行',
    createdAt: TS,
    expiresAt: TS + 600_000,
    ...overrides,
  };
}

function makeQuestion(overrides: Partial<InteractionRequest> = {}): InteractionRequest {
  return {
    requestId: 'req-q-1',
    kind: 'question',
    agentType: 'claude-code',
    sessionId: 'sess-1',
    cwd: CWD,
    projectName: 'vigil-p1-proj',
    toolName: 'AskUserQuestion',
    createdAt: TS,
    expiresAt: TS + 600_000,
    questions: [{ question: '继续吗？', options: ['继续', '取消'], isMultiSelect: false }],
    ...overrides,
  };
}

async function connectRawSocket(socketPath: string): Promise<Socket> {
  const socket = createConnection(socketPath);
  CLEANUP.push(() => {
    if (!socket.destroyed) socket.destroy();
  });
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', () => resolve());
    socket.once('error', (err) => reject(err));
  });
  return socket;
}

describe('P1-6 · AskUserQuestion 带 toolUseId 时的孤儿清理', () => {
  it('带 toolUseId 的 question 仅由匹配的 tool_end 或边界事件清理，不被无关 tool_end 误杀', async () => {
    const broadcasts: IpcServerMessage[] = [];
    const broker = new InteractionBroker({
      findSession: () => undefined,
      getSessionByKey: () => undefined,
      onSessionUpdated: () => undefined,
      broadcast: (m) => broadcasts.push(m),
      now: () => TS,
      log: () => undefined,
    });

    const q1 = broker.enqueue(
      makeQuestion({
        requestId: 'req-q-tu-1',
        toolUseId: 'tu-q-1',
      }),
    );
    // 不匹配的 tool_end 不清理
    expect(
      broker.resolveOrphanForActivity({
        sessionId: 'sess-1',
        toolUseId: 'tu-other',
        toolName: 'Read',
        eventKind: 'tool_end',
      }),
    ).toBe(0);
    expect(broker.getPendingInteractions()).toHaveLength(1);

    // 匹配的 tool_end（匹配 toolUseId）立即清理
    expect(
      broker.resolveOrphanForActivity({
        sessionId: 'sess-1',
        toolUseId: 'tu-q-1',
        toolName: 'AskUserQuestion',
        eventKind: 'tool_end',
      }),
    ).toBe(1);
    expect(await q1).toEqual({
      requestId: 'req-q-tu-1',
      action: 'fallback_native',
      reason: 'resolved_in_terminal',
    });
    expect(broker.getPendingInteractions()).toHaveLength(0);

    // 边界事件（session_end / agent_settled / user_prompt_submit）也必须清理带 toolUseId 的 question
    for (const eventKind of ['session_end', 'agent_settled', 'user_prompt_submit'] as const) {
      const reqId = `req-q-boundary-${eventKind}`;
      const p = broker.enqueue(
        makeQuestion({
          requestId: reqId,
          toolUseId: `tu-${eventKind}`,
        }),
      );
      expect(
        broker.resolveOrphanForActivity({
          sessionId: 'sess-1',
          eventKind,
        }),
      ).toBe(1);
      expect((await p).reason).toBe('resolved_in_terminal');
      expect(broker.getPendingInteractions()).toHaveLength(0);
    }
  });
});

describe('P1-7 · 异步前台退让探测期间 hook 断连不留幽灵卡', () => {
  it('真实 UnixSocketServer + LiveDaemon：shouldDeferToForeground 等待期客户端断开，不入队幽灵确认卡', async () => {
    const socketPath = await tempSocketPath();
    const server = new UnixSocketServer({ socketPath });

    let deferralStarted!: () => void;
    const deferralStartedP = new Promise<void>((resolve) => {
      deferralStarted = resolve;
    });
    let releaseDeferral!: () => void;
    const releaseDeferralP = new Promise<void>((resolve) => {
      releaseDeferral = resolve;
    });

    const daemon = new LiveDaemon({
      ingestion: new NoopIngestion(),
      ipc: server,
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      paneFocusProber: {
        isKittyWindowFocused: async () => {
          deferralStarted();
          await releaseDeferralP;
          return false;
        },
      },
      onLog: () => undefined,
    });
    await daemon.start();
    CLEANUP.push(() => daemon.stop());

    // 建立 UI 订阅者，并通过 IPC 上报前台焦点状态，使 shouldDeferToForeground 进入异步探测
    const uiClient = new UnixSocketClient({ socketPath, autoSubscribe: true, reconnect: false });
    const uiMessages: IpcServerMessage[] = [];
    uiClient.onMessage((msg) => uiMessages.push(msg));
    CLEANUP.push(() => uiClient.close());
    await uiClient.connect();
    await waitFor(() => uiMessages.find((m) => m.type === 'snapshot'), 'UI snapshot');
    uiClient.send({
      type: 'client_focus_state',
      state: {
        frontmostBundleId: 'net.kovidgoyal.kitty',
        frontmostAppName: 'kitty',
        foregroundDeferralMode: 'all',
        updatedAt: Date.now(),
      },
    });
    await delay(20);

    // 发送一个会使 session 进入上下文并触发 shouldDeferToForeground 的交互请求
    daemon.handleBatch({
      sessionId: 'sess-p17',
      agentType: 'claude-code',
      cwd: CWD,
      events: [
        {
          kind: 'session_meta',
          id: 'm1',
          parentId: null,
          ts: Date.now(),
          sessionId: 'sess-p17',
          cwd: CWD,
          agentType: 'claude-code',
        },
        {
          kind: 'action_started',
          id: 'a1',
          parentId: 'm1',
          ts: Date.now(),
          callId: 'call-p17',
          tool: 'Bash',
          category: 'other',
          command: 'rm -rf /tmp/demo',
        },
      ],
    });

    const hookSocket = await connectRawSocket(socketPath);
    hookSocket.write(
      `${JSON.stringify({
        type: 'interaction_request',
        request: makePermission({
          requestId: 'req-ghost-race',
          sessionId: 'sess-p17',
          command: 'rm -rf /tmp/demo',
          terminal: { termBundleId: 'net.kovidgoyal.kitty', kittyWindowId: '15' },
          createdAt: Date.now(),
          expiresAt: Date.now() + 600_000,
        }),
      })}\n`,
    );

    // 等 shouldDeferToForeground 正在挂起时，强行断开 hook socket
    await deferralStartedP;
    hookSocket.destroy();
    // 让服务端处理 close/dropClient
    await delay(40);

    // 放行 shouldDeferToForeground（返回不退让，若无防护此时就会 enqueue 幽灵卡）
    releaseDeferral();
    await delay(60);

    expect(daemon.getPendingInteractions()).toHaveLength(0);
    expect(uiMessages.some((m) => m.type === 'interaction_prompt')).toBe(false);
    const snap = daemon.getSnapshots().find((s) => s.sessionId === 'sess-p17');
    expect(snap?.liveState).not.toBe('waiting_user');
  });

  it('InteractionBroker 直接调用时：deferral 期间收到 requester_disconnected 立即中止入队', async () => {
    const record = makeRecord({ sessionId: 'sess-p17-direct' });
    const records = new Map([[record.key, record]]);
    const broadcasts: IpcServerMessage[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });

    const broker = new InteractionBroker({
      findSession: () => record,
      getSessionByKey: (k) => records.get(k),
      onSessionUpdated: () => undefined,
      broadcast: (m) => broadcasts.push(m),
      shouldDeferToForeground: async () => {
        await gate;
        return { defer: false, reason: 'none' };
      },
      now: () => TS,
      log: () => undefined,
    });

    const reqP = broker.handleRequest(
      makePermission({ requestId: 'req-p17-direct', sessionId: 'sess-p17-direct' }),
      { hasSubscribers: true },
    );
    await Promise.resolve();
    broker.handleResponse({
      requestId: 'req-p17-direct',
      action: 'fallback_native',
      reason: 'requester_disconnected',
    });
    release();

    const res = await reqP;
    expect(res).toEqual({
      requestId: 'req-p17-direct',
      action: 'fallback_native',
      reason: 'requester_disconnected',
    });
    expect(broker.getPendingInteractions()).toHaveLength(0);
    expect(broadcasts.some((m) => m.type === 'interaction_prompt')).toBe(false);
    expect(record.liveState).toBe('executing_tool');
  });
});

describe('P1-8 · 同会话并发审批共存与 waiting_user 精确恢复', () => {
  it('同命令但不同非空 toolUseId 的并发请求共存，且仅当全部收口后才退出 waiting_user', async () => {
    const record = makeRecord({
      sessionId: 'sess-conc',
      liveState: 'executing_tool',
      waitingPrompt: undefined,
    });
    const records = new Map([[record.key, record]]);
    const broadcasts: IpcServerMessage[] = [];

    const broker = new InteractionBroker({
      findSession: () => record,
      getSessionByKey: (k) => records.get(k),
      onSessionUpdated: () => undefined,
      broadcast: (m) => broadcasts.push(m),
      now: () => TS,
      log: () => undefined,
    });

    const p1 = broker.enqueue(
      makePermission({
        requestId: 'req-c1',
        sessionId: 'sess-conc',
        toolName: 'Bash',
        toolUseId: 'tu-c1',
        command: 'npm test',
        createdAt: TS,
      }),
    );
    const p2 = broker.enqueue(
      makePermission({
        requestId: 'req-c2',
        sessionId: 'sess-conc',
        toolName: 'Bash',
        toolUseId: 'tu-c2',
        command: 'npm test',
        createdAt: TS + 10,
      }),
    );

    expect(broker.getPendingInteractions().map((r) => r.requestId)).toEqual(['req-c1', 'req-c2']);
    expect(record.liveState).toBe('waiting_user');

    // 先解决 req-c1：req-c2 仍在挂起，绝不能提前退出 waiting_user
    broker.handleResponse({ requestId: 'req-c1', action: 'allow' });
    expect((await p1).action).toBe('allow');
    expect(broker.getPendingInteractions().map((r) => r.requestId)).toEqual(['req-c2']);
    expect(record.liveState).toBe('waiting_user');
    expect(record.waitingPrompt).toContain('等待你确认');

    // 再解决 req-c2：此时无挂起项，恢复为入队前的 executing_tool
    broker.handleResponse({ requestId: 'req-c2', action: 'allow' });
    expect((await p2).action).toBe('allow');
    expect(broker.getPendingInteractions()).toHaveLength(0);
    expect(record.liveState).toBe('executing_tool');
    expect(record.waitingPrompt).toBeUndefined();
  });

  it('无 toolUseId 的同命令重放仍正确去重 superseded', async () => {
    const broker = new InteractionBroker({
      findSession: () => undefined,
      getSessionByKey: () => undefined,
      onSessionUpdated: () => undefined,
      broadcast: () => undefined,
      now: () => TS,
      log: () => undefined,
    });

    const p1 = broker.enqueue(
      makePermission({
        requestId: 'req-no-tu-1',
        toolUseId: undefined,
        command: 'npm run build',
      }),
    );
    const p2 = broker.enqueue(
      makePermission({
        requestId: 'req-no-tu-2',
        toolUseId: undefined,
        command: 'npm run build',
      }),
    );

    expect(await p1).toEqual({
      requestId: 'req-no-tu-1',
      action: 'fallback_native',
      reason: 'superseded',
    });
    expect(broker.getPendingInteractions().map((r) => r.requestId)).toEqual(['req-no-tu-2']);
    broker.clearAll();
    await p2;
  });
});

describe('P1-9 · handleBatch 保护 waiting_user、探针缓存校验与 3 分钟僵尸收割例外', () => {
  it('handleBatch：InteractionBroker 持有挂起交互时，非收口背景事件不得覆盖 waiting_user', async () => {
    const ipc = new MockIpc();
    let now = TS;
    const daemon = new LiveDaemon({
      ingestion: new NoopIngestion(),
      ipc,
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      now: () => now,
    });
    await daemon.start();
    CLEANUP.push(() => daemon.stop());

    daemon.handleBatch({
      sessionId: 'sess-batch-lock',
      agentType: 'claude-code',
      cwd: CWD,
      events: [
        {
          kind: 'session_meta',
          id: 'm1',
          parentId: null,
          ts: now,
          sessionId: 'sess-batch-lock',
          cwd: CWD,
          agentType: 'claude-code',
        },
        {
          kind: 'user_prompt',
          id: 'u1',
          parentId: 'm1',
          ts: now + 10,
          text: '运行测试',
        },
      ],
    });

    const pendingP = daemon.handleInteractionRequest(
      makePermission({
        requestId: 'req-lock-1',
        sessionId: 'sess-batch-lock',
        createdAt: now + 20,
        expiresAt: now + 600_000,
      }),
      { hasSubscribers: true },
    );
    await Promise.resolve();
    expect(daemon.getSnapshots()[0]?.liveState).toBe('waiting_user');

    // 到达非收口背景事件（action_started + lifecycle: executing_tool）
    now += 1000;
    daemon.handleBatch({
      sessionId: 'sess-batch-lock',
      agentType: 'claude-code',
      cwd: CWD,
      events: [
        {
          kind: 'action_started',
          id: 'a1',
          parentId: 'u1',
          ts: now,
          callId: 'call-bg-1',
          tool: 'Read',
          category: 'inspect',
          targetPath: `${CWD}/src/a.ts`,
        },
        {
          kind: 'lifecycle',
          id: 'lc-bg',
          parentId: 'a1',
          ts: now,
          state: 'executing_tool',
        },
      ],
    });

    const snap = daemon.getSnapshots().find((s) => s.sessionId === 'sess-batch-lock');
    expect(snap?.liveState).toBe('waiting_user');
    expect(snap?.waitingPrompt).toContain('等待你确认');

    daemon.handleInteractionResponse({ requestId: 'req-lock-1', action: 'allow' });
    await pendingP;
  });

  it('scheduleApprovalGateCheck：command/approvalHint 变化或缓存超过重探窗口时不会短路跳过', async () => {
    vi.useFakeTimers();
    let now = TS;
    vi.setSystemTime(now);
    const probeCommands: string[] = [];

    const daemon = new LiveDaemon({
      ingestion: new NoopIngestion(),
      ipc: new MockIpc(),
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      processProbe: {
        async probeCommand(input) {
          probeCommands.push(input.command);
          // 第一次返回 running，后续返回 not_found
          return probeCommands.length === 1
            ? { verdict: 'running', pid: 100, cpuPercent: 10, state: 'R', detail: 'running' }
            : { verdict: 'not_found' };
        },
      },
      now: () => now,
    });
    await daemon.start();
    CLEANUP.push(() => daemon.stop());

    // 1) 同一个 callId 先是高危命令，2.8s 探针返回 running（写入缓存）
    daemon.handleBatch({
      sessionId: 'agy-cache-1',
      agentType: 'antigravity',
      cwd: CWD,
      events: [
        {
          kind: 'session_meta',
          id: 'm1',
          parentId: null,
          ts: now,
          sessionId: 'agy-cache-1',
          cwd: CWD,
          agentType: 'antigravity',
        },
        {
          kind: 'action_started',
          id: 'a1',
          parentId: 'm1',
          ts: now,
          callId: 'call-cache-1',
          tool: 'run_command',
          category: 'other',
          command: 'sudo echo step1',
        },
        {
          kind: 'lifecycle',
          id: 'lc1',
          parentId: 'a1',
          ts: now,
          state: 'executing_tool',
        },
      ],
    });

    now += 2_800;
    await vi.advanceTimersByTimeAsync(2_800);
    expect(probeCommands).toEqual(['sudo echo step1']);

    // 2) 同一 callId 后续批次更新为更完整命令且回填 requiresApprovalHint=true：不得被旧 running 缓存短路
    now += 200;
    daemon.handleBatch({
      sessionId: 'agy-cache-1',
      agentType: 'antigravity',
      cwd: CWD,
      events: [
        {
          kind: 'action_started',
          id: 'a2',
          parentId: 'a1',
          ts: now - 3_000,
          callId: 'call-cache-1',
          tool: 'run_command',
          category: 'other',
          command: 'sudo rm -rf /tmp/target',
          requiresApprovalHint: true,
        },
      ],
    });

    now += 100;
    await vi.advanceTimersByTimeAsync(100);
    expect(probeCommands).toEqual(['sudo echo step1', 'sudo rm -rf /tmp/target']);
    expect(daemon.getSnapshots()[0]?.liveState).toBe('waiting_user');
  });

  it('3 分钟僵尸收割器绝不强杀正在等待原生命令/文件授权的 Antigravity 会话', async () => {
    let now = TS;
    const daemon = new LiveDaemon({
      ingestion: new NoopIngestion(),
      ipc: new MockIpc(),
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      processProbe: {
        async probeCommand(): Promise<ProcessProbeResult> {
          return { verdict: 'not_found' };
        },
      },
      now: () => now,
    });

    daemon.handleBatch({
      sessionId: 'agy-native-wait',
      agentType: 'antigravity',
      cwd: CWD,
      events: [
        {
          kind: 'session_meta',
          id: 'm1',
          parentId: null,
          ts: now,
          sessionId: 'agy-native-wait',
          cwd: CWD,
          agentType: 'antigravity',
        },
        {
          kind: 'action_started',
          id: 'a1',
          parentId: 'm1',
          ts: now,
          callId: 'call-native-1',
          tool: 'run_command',
          category: 'other',
          command: 'mcak dev',
          requiresApprovalHint: true,
        },
        {
          kind: 'lifecycle',
          id: 'lc1',
          parentId: 'a1',
          ts: now,
          state: 'executing_tool',
        },
      ],
    });

    // 2.5s 后触发探针进入原生 waiting_user
    now = TS + 2_500;
    daemon.checkStalled();
    await Promise.resolve();
    expect(daemon.getSnapshots()[0]?.liveState).toBe('waiting_user');

    // 静默 4 分钟（超过 3 分钟 WAITING_USER_ZOMBIE_TIMEOUT_MS，未超过 30 分钟 IDLE_INACTIVE_AFTER_MS）
    now = TS + 245_000;
    daemon.checkStalled();
    await Promise.resolve();

    const snap = daemon.getSnapshots()[0];
    expect(snap?.liveState).toBe('waiting_user');
    expect(snap?.waitingPrompt).toBe('等待你在宿主窗口确认命令授权');
  });
});

describe('P1-10 · probeSeq 代际校验防止旧慢探针遮蔽或取消新工具审批', () => {
  it('旧工具慢探针在途期间切换新工具，旧探针落盘结果被丢弃且不阻断/取消新工具审批', async () => {
    vi.useFakeTimers();
    let now = TS;
    vi.setSystemTime(now);

    let resolveSlowProbe1!: (res: ProcessProbeResult) => void;
    const slowProbe1P = new Promise<ProcessProbeResult>((resolve) => {
      resolveSlowProbe1 = resolve;
    });
    const probeCalls: string[] = [];

    const probePort: ProcessProbePort = {
      probeCommand(input) {
        probeCalls.push(input.command);
        if (input.command.includes('step1')) {
          return slowProbe1P;
        }
        return Promise.resolve({ verdict: 'not_found' });
      },
    };

    const daemon = new LiveDaemon({
      ingestion: new NoopIngestion(),
      ipc: new MockIpc(),
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      processProbe: probePort,
      now: () => now,
    });
    await daemon.start();
    CLEANUP.push(() => daemon.stop());

    // 1) 工具 1（requiresApprovalHint=true）发起慢探针
    daemon.handleBatch({
      sessionId: 'agy-seq-1',
      agentType: 'antigravity',
      cwd: CWD,
      events: [
        {
          kind: 'session_meta',
          id: 'm1',
          parentId: null,
          ts: now,
          sessionId: 'agy-seq-1',
          cwd: CWD,
          agentType: 'antigravity',
        },
        {
          kind: 'action_started',
          id: 'a1',
          parentId: 'm1',
          ts: now,
          callId: 'call-seq-1',
          tool: 'run_command',
          category: 'other',
          command: 'sudo echo step1',
          requiresApprovalHint: true,
        },
        {
          kind: 'lifecycle',
          id: 'lc1',
          parentId: 'a1',
          ts: now,
          state: 'executing_tool',
        },
      ],
    });

    now += 2_500;
    await vi.advanceTimersByTimeAsync(2_500);
    expect(probeCalls).toEqual(['sudo echo step1']);

    // 2) 工具 1 的慢探针尚未返回，工具 1 完成并立刻切换到工具 2（call-seq-2）
    now += 100;
    daemon.handleBatch({
      sessionId: 'agy-seq-1',
      agentType: 'antigravity',
      cwd: CWD,
      events: [
        {
          kind: 'action_finished',
          id: 'f1',
          parentId: 'a1',
          ts: now,
          callId: 'call-seq-1',
          tool: 'run_command',
          category: 'other',
          isError: false,
        },
        {
          kind: 'action_started',
          id: 'a2',
          parentId: 'f1',
          ts: now,
          callId: 'call-seq-2',
          tool: 'run_command',
          category: 'other',
          command: 'sudo rm -rf /tmp/step2',
          requiresApprovalHint: true,
        },
        {
          kind: 'lifecycle',
          id: 'lc2',
          parentId: 'a2',
          ts: now,
          state: 'executing_tool',
        },
      ],
    });

    // 3) 在工具 2 等待 2.5s 阈值期间，旧工具 1 的慢探针延迟 resolve（返回 running）
    now += 200;
    await vi.advanceTimersByTimeAsync(200);
    resolveSlowProbe1({
      verdict: 'running',
      pid: 9999,
      cpuPercent: 5,
      state: 'R',
      detail: 'old step1',
    });
    await Promise.resolve();
    await Promise.resolve();

    // 4) 推进到工具 2 的 2.5s 阈值：工具 2 的审批定时器绝不能被旧探针取消或遮蔽
    now += 2_300;
    await vi.advanceTimersByTimeAsync(2_300);

    expect(probeCalls).toEqual(['sudo echo step1', 'sudo rm -rf /tmp/step2']);
    const snap = daemon.getSnapshots().find((s) => s.sessionId === 'agy-seq-1');
    expect(snap?.liveState).toBe('waiting_user');
    expect(snap?.waitingPrompt).toBe('等待你在宿主窗口确认命令授权');
  });
});

describe('P1-11 · 已通过授权与构建阶段切换防误报 waiting_user 回归', () => {
  it('BypassSandbox 命令收到 GENERIC RUNNING（approvedCallIds）后清除 requiresApprovalHint，探针 not_found 也不误报 waiting_user', async () => {
    vi.useFakeTimers();
    let now = TS;
    vi.setSystemTime(now);

    let probeCount = 0;
    const daemon = new LiveDaemon({
      ingestion: new NoopIngestion(),
      ipc: new MockIpc(),
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      processProbe: {
        async probeCommand(): Promise<ProcessProbeResult> {
          probeCount += 1;
          return { verdict: 'not_found' };
        },
      },
      now: () => now,
    });
    await daemon.start();
    CLEANUP.push(() => daemon.stop());

    daemon.handleBatch({
      sessionId: 'agy-bg-approved-1',
      agentType: 'antigravity',
      cwd: CWD,
      events: [
        {
          kind: 'session_meta',
          id: 'm1',
          parentId: null,
          ts: now,
          sessionId: 'agy-bg-approved-1',
          cwd: CWD,
          agentType: 'antigravity',
        },
        {
          kind: 'action_started',
          id: 'a1',
          parentId: 'm1',
          ts: now,
          callId: 'call-bg-approved-1',
          tool: 'run_command',
          category: 'other',
          command: 'cd macos && mcak dev',
          requiresApprovalHint: true,
        },
        {
          kind: 'lifecycle',
          id: 'lc-start',
          parentId: 'a1',
          ts: now,
          state: 'executing_tool',
        },
      ],
    });

    // 宿主发出 GENERIC RUNNING（已通过审批进入后台任务）
    now += 500;
    daemon.handleBatch({
      sessionId: 'agy-bg-approved-1',
      agentType: 'antigravity',
      cwd: CWD,
      events: [
        {
          kind: 'lifecycle',
          id: 'lc-bg-running',
          parentId: 'lc-start',
          ts: now,
          state: 'executing_tool',
          detail: '后台任务运行中 (run_command)',
          approvedCallIds: ['call-bg-approved-1'],
        },
      ],
    });

    const afterApproved = daemon.getSnapshots().find((s) => s.sessionId === 'agy-bg-approved-1');
    expect(afterApproved?.activeTool?.requiresApprovalHint).toBeUndefined();
    expect(afterApproved?.liveState).toBe('executing_tool');

    // 越过 2.5s 与 6s 重查窗口，仍保持 executing_tool 且不触发 waiting_user
    now += 10_000;
    await vi.advanceTimersByTimeAsync(10_000);
    daemon.checkStalled();
    await Promise.resolve();

    const finalSnap = daemon.getSnapshots().find((s) => s.sessionId === 'agy-bg-approved-1');
    expect(finalSnap?.liveState).toBe('executing_tool');
    expect(finalSnap?.waitingPrompt).toBeUndefined();
    expect(probeCount).toBe(0);
  });

  it('已观测运行中的 BypassSandbox 命令在阶段切换时单次 not_found 不误报，恢复后保持 executing_tool；连续两次 not_found 仍进入 waiting_user', async () => {
    vi.useFakeTimers();
    let now = TS;
    vi.setSystemTime(now);

    const probePlan: ProcessProbeResult[] = [
      // 用例 A（call-stage-recover）：t=2.5s running -> t=8.5s not_found -> t=10s/11.5s running
      { verdict: 'running', pid: 101, cpuPercent: 15, state: 'R', detail: 'xcodegen' },
      { verdict: 'not_found' },
      { verdict: 'running', pid: 102, cpuPercent: 25, state: 'R', detail: 'xcodebuild' },
      // 用例 B（call-stage-dead）：t=2.5s running -> t=8.5s not_found -> t=10s not_found
      { verdict: 'running', pid: 201, cpuPercent: 12, state: 'R', detail: 'mcak' },
      { verdict: 'not_found' },
      { verdict: 'not_found' },
    ];
    let probeIdx = 0;

    const daemon = new LiveDaemon({
      ingestion: new NoopIngestion(),
      ipc: new MockIpc(),
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      processProbe: {
        async probeCommand(): Promise<ProcessProbeResult> {
          const next = probePlan[probeIdx];
          probeIdx += 1;
          return next ?? { verdict: 'not_found' };
        },
      },
      now: () => now,
    });
    await daemon.start();
    CLEANUP.push(() => daemon.stop());

    // 1) 单次阶段切换空窗后恢复为 running
    daemon.handleBatch({
      sessionId: 'agy-stage-recover',
      agentType: 'antigravity',
      cwd: CWD,
      events: [
        {
          kind: 'session_meta',
          id: 'm1',
          parentId: null,
          ts: now,
          sessionId: 'agy-stage-recover',
          cwd: CWD,
          agentType: 'antigravity',
        },
        {
          kind: 'action_started',
          id: 'a1',
          parentId: 'm1',
          ts: now,
          callId: 'call-stage-recover',
          tool: 'run_command',
          category: 'other',
          command: 'cd macos && mcak dev',
          requiresApprovalHint: true,
        },
        {
          kind: 'lifecycle',
          id: 'lc1',
          parentId: 'a1',
          ts: now,
          state: 'executing_tool',
        },
      ],
    });

    // t=2.5s：首次探针 observed running
    now += 2_500;
    await vi.advanceTimersByTimeAsync(2_500);
    expect(probeIdx).toBe(1);
    expect(daemon.getSnapshots().find((s) => s.sessionId === 'agy-stage-recover')?.liveState).toBe(
      'executing_tool',
    );

    // t=8.5s：重查碰到阶段空窗返回 not_found -> 进入二次确认等待，不得立刻翻成 waiting_user
    now += 6_000;
    await vi.advanceTimersByTimeAsync(6_000);
    expect(probeIdx).toBe(2);
    expect(daemon.getSnapshots().find((s) => s.sessionId === 'agy-stage-recover')?.liveState).toBe(
      'executing_tool',
    );

    // 等待窗口内 checkStalled 也不得绕过二次确认直接判 waiting_user
    now += 500;
    await vi.advanceTimersByTimeAsync(500);
    daemon.checkStalled();
    await Promise.resolve();
    expect(probeIdx).toBe(2);
    expect(daemon.getSnapshots().find((s) => s.sessionId === 'agy-stage-recover')?.liveState).toBe(
      'executing_tool',
    );

    // t=11.5s（跨过 1.5s 二次确认延迟）：恢复为 running，保持 executing_tool
    now += 2_500;
    await vi.advanceTimersByTimeAsync(2_500);
    expect(probeIdx).toBe(3);
    expect(daemon.getSnapshots().find((s) => s.sessionId === 'agy-stage-recover')?.liveState).toBe(
      'executing_tool',
    );

    // 收尾第一个工具，开始第二个测试场景
    daemon.handleBatch({
      sessionId: 'agy-stage-recover',
      agentType: 'antigravity',
      cwd: CWD,
      events: [
        {
          kind: 'action_finished',
          id: 'f1',
          parentId: 'lc1',
          ts: now,
          callId: 'call-stage-recover',
          tool: 'run_command',
          category: 'other',
          isError: false,
        },
        {
          kind: 'action_started',
          id: 'a2',
          parentId: 'f1',
          ts: now,
          callId: 'call-stage-dead',
          tool: 'run_command',
          category: 'other',
          command: 'cd macos && mcak dev',
          requiresApprovalHint: true,
        },
        {
          kind: 'lifecycle',
          id: 'lc2',
          parentId: 'a2',
          ts: now,
          state: 'executing_tool',
        },
      ],
    });

    // t+2.5s：observed running
    now += 2_500;
    await vi.advanceTimersByTimeAsync(2_500);
    expect(probeIdx).toBe(4);
    expect(daemon.getSnapshots().find((s) => s.sessionId === 'agy-stage-recover')?.liveState).toBe(
      'executing_tool',
    );

    // t+8.5s：首次 not_found 暂不切换
    now += 6_000;
    await vi.advanceTimersByTimeAsync(6_000);
    expect(probeIdx).toBe(5);
    expect(daemon.getSnapshots().find((s) => s.sessionId === 'agy-stage-recover')?.liveState).toBe(
      'executing_tool',
    );

    // t+10.0s（+1.5s 二次确认）：连续第二次 not_found -> 进入 waiting_user
    now += 1_500;
    await vi.advanceTimersByTimeAsync(1_500);
    expect(probeIdx).toBe(6);
    const deadSnap = daemon.getSnapshots().find((s) => s.sessionId === 'agy-stage-recover');
    expect(deadSnap?.liveState).toBe('waiting_user');
    expect(deadSnap?.waitingPrompt).toBe('等待你在宿主窗口确认命令授权');
  });
});
