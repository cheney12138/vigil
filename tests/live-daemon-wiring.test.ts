import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  CODEX_APP_BUNDLE_ID,
  CODEX_APP_SESSION_PREFIX,
  CODEX_DESKTOP_TERMINAL_HINT,
  CodexAppServerBridge,
  type CodexAppServerProcess,
} from '../src/adapters/codex/index.js';
import { UnixSocketClient } from '../src/adapters/ipc/unix-socket-client.js';
import { UnixSocketServer } from '../src/adapters/ipc/unix-socket-server.js';
import { InteractionBroker } from '../src/app/daemon/interaction-broker.js';
import { RuntimeStateStore } from '../src/app/daemon/runtime-state-store.js';
import { LiveDaemon } from '../src/app/live-daemon.js';
import { SessionEngine } from '../src/domain/index.js';
import type { FactEvent } from '../src/domain/types.js';
import type {
  IpcServerHandlers,
  IpcServerMessage,
  IpcServerPort,
  L2DiagnosisRequest,
  LiveFactsBatch,
  LiveIngestionPort,
  SemanticAnnotation,
  SemanticDiagnoserPort,
} from '../src/ports/index.js';

const TS = 1_736_000_000_000;
const CLEANUPS: Array<() => Promise<void> | void> = [];
const TEMP_DIRS: string[] = [];

afterEach(async () => {
  for (const fn of CLEANUPS.splice(0).reverse()) {
    try {
      await fn();
    } catch {
      /* ignore cleanup errors */
    }
  }
  while (TEMP_DIRS.length > 0) {
    const dir = TEMP_DIRS.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  TEMP_DIRS.push(dir);
  return dir;
}

async function waitFor<T>(
  probe: () => T | undefined | null | false,
  label: string,
  timeoutMs = 3000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = probe();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

class MockAppServerProcess extends EventEmitter implements CodexAppServerProcess {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly sentMessages: Array<Record<string, unknown>> = [];
  readonly killSignals: Array<NodeJS.Signals | number | undefined> = [];
  private stdinBuffer = '';

  constructor() {
    super();
    this.stdin.on('data', (chunk: Buffer | string) => {
      this.stdinBuffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      let nl = this.stdinBuffer.indexOf('\n');
      while (nl >= 0) {
        const line = this.stdinBuffer.slice(0, nl).trim();
        this.stdinBuffer = this.stdinBuffer.slice(nl + 1);
        if (line.length > 0) {
          this.sentMessages.push(JSON.parse(line) as Record<string, unknown>);
        }
        nl = this.stdinBuffer.indexOf('\n');
      }
    });
  }

  pushFromServer(payload: Record<string, unknown>): void {
    this.stdout.write(`${JSON.stringify(payload)}\n`);
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killSignals.push(signal);
    return true;
  }
}

class ControllableIngestion implements LiveIngestionPort {
  private onBatch: ((batch: LiveFactsBatch) => void) | undefined;
  started = false;
  stopped = false;

  async start(onBatch: (batch: LiveFactsBatch) => void): Promise<void> {
    this.started = true;
    this.onBatch = onBatch;
  }

  async stop(): Promise<void> {
    this.stopped = true;
  }

  emit(batch: LiveFactsBatch): void {
    this.onBatch?.(batch);
  }
}

class MockIpcWithSubscribers implements IpcServerPort {
  readonly socketPath = '/tmp/agentpulse-wiring-mock.sock';
  readonly messages: IpcServerMessage[] = [];
  handlers: IpcServerHandlers | undefined;
  subscriberCount = 1;

  async start(handlers: IpcServerHandlers): Promise<void> {
    this.handlers = handlers;
  }

  broadcast(message: IpcServerMessage): void {
    this.messages.push(message);
  }

  async stop(): Promise<void> {}

  getSubscriberCount(): number {
    return this.subscriberCount;
  }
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
      createdAt: Date.now(),
    };
  }
}

function makeCompletedFacts(sessionId: string, cwd: string, baseTs: number): readonly FactEvent[] {
  return [
    {
      id: `${sessionId}-m1`,
      parentId: null,
      ts: baseTs,
      kind: 'session_meta',
      sessionId,
      cwd,
      agentType: 'pi',
    },
    {
      id: `${sessionId}-u1`,
      parentId: `${sessionId}-m1`,
      ts: baseTs + 100,
      kind: 'user_prompt',
      text: '运行一次校验',
    },
    {
      id: `${sessionId}-a1`,
      parentId: `${sessionId}-u1`,
      ts: baseTs + 200,
      kind: 'assistant_note',
      text: '已完成校验',
      hasThinking: false,
      stopReason: 'stop',
    },
  ];
}

function seedCodexThreadsDb(
  codexRoot: string,
  rows: ReadonlyArray<{ id: string; title?: string; cwd?: string; updatedAtMs: number }>,
): void {
  const dbPath = path.join(codexRoot, 'state_5.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE threads (
      id TEXT PRIMARY KEY,
      title TEXT,
      cwd TEXT,
      source TEXT,
      archived INTEGER DEFAULT 0,
      updated_at_ms INTEGER
    );
  `);
  const insert = db.prepare(
    'INSERT INTO threads (id, title, cwd, source, archived, updated_at_ms) VALUES (?, ?, ?, ?, 0, ?)',
  );
  for (const row of rows) {
    insert.run(row.id, row.title ?? null, row.cwd ?? null, 'desktop', row.updatedAtMs);
  }
  db.close();
}

describe('LiveDaemon 接线集成验证', () => {
  it('InteractionBroker.cancelExternalRequest 支持幂等消解并恢复会话状态', async () => {
    let now = TS;
    const broadcasts: IpcServerMessage[] = [];
    const sessionRecord = {
      key: 'sess:codexapp:t-1:0',
      sessionId: 'codexapp:t-1',
      aliases: new Set(['codexapp:t-1']),
      agentType: 'codex',
      cwd: '/Users/dev/app',
      projectName: 'app',
      isActive: true,
      lastActivityAt: TS,
      liveState: 'waiting_user' as const,
      waitingPrompt: 'Codex Desktop 正在等待你回答问题',
      activeToolFromFacts: false,
      pendingToolCalls: new Map(),
      beaconDriven: true,
      engine: new SessionEngine(),
      facts: [],
      diagnosedEpisodes: new Set<string>(),
      diagnosedTurnSignatures: new Set<string>(),
      autoDiagnosedAlertKeys: new Set<string>(),
      previewedRunningTurns: new Set<string>(),
      inFlightEpisodes: new Set<string>(),
      l2Issued: 0,
      draining: false,
    };

    const broker = new InteractionBroker({
      findSession: () => sessionRecord,
      getSessionByKey: (key) => (key === sessionRecord.key ? sessionRecord : undefined),
      onSessionUpdated: () => undefined,
      broadcast: (msg) => broadcasts.push(msg),
      now: () => now,
      log: () => undefined,
    });

    const pendingPromise = broker.handleRequest(
      {
        requestId: 'codex-rpc:req-1',
        kind: 'question',
        agentType: 'codex',
        sessionId: 'codexapp:t-1',
        cwd: '/Users/dev/app',
        projectName: 'app',
        toolName: 'request_user_input',
        createdAt: now,
        expiresAt: now + 60_000,
        questions: [{ question: '继续吗？', options: ['是', '否'], isMultiSelect: false }],
      },
      { hasSubscribers: true },
    );

    expect(broker.getPendingInteractions()).toHaveLength(1);
    now += 100;

    expect(broker.cancelExternalRequest('codex-rpc:req-1', 'codex_desktop_resolved')).toBe(true);
    const response = await pendingPromise;
    expect(response).toEqual({
      requestId: 'codex-rpc:req-1',
      action: 'fallback_native',
      reason: 'codex_desktop_resolved',
    });
    expect(broker.getPendingInteractions()).toHaveLength(0);
    expect(sessionRecord.liveState).toBe('thinking');
    expect(sessionRecord.waitingPrompt).toBeUndefined();
    expect(broadcasts.some((m) => m.type === 'interaction_resolved' && m.requestId === 'codex-rpc:req-1')).toBe(
      true,
    );

    // 重复或不存在的 requestId 必须幂等无操作
    const countBefore = broadcasts.length;
    expect(broker.cancelExternalRequest('codex-rpc:req-1', 'codex_desktop_resolved')).toBe(false);
    expect(broker.cancelExternalRequest('unknown-id', 'codex_desktop_resolved')).toBe(false);
    expect(broadcasts).toHaveLength(countBefore);
  });

  it('CodexAppServerBridge 接入 LiveDaemon：thread/started + requestUserInput + serverRequest/resolved 全链路闭环', async () => {
    const codexRoot = await makeTempDir('agentpulse-codex-root-');
    seedCodexThreadsDb(codexRoot, [
      {
        id: 'thr-warm',
        title: '预热线程标题',
        cwd: '/Users/dev/warm-workspace',
        updatedAtMs: TS,
      },
    ]);

    const proc = new MockAppServerProcess();
    const ipc = new MockIpcWithSubscribers();
    let bridgeInstance: CodexAppServerBridge | undefined;

    const daemon = new LiveDaemon({
      ingestion: new ControllableIngestion(),
      ipc,
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      codexRoot,
      now: () => TS,
      codexAppServerBridge: (callbacks) => {
        bridgeInstance = new CodexAppServerBridge({
          codexRoot,
          codexBinary: '/mock/codex',
          pollIntervalMs: 60_000,
          isDesktopRunning: async () => true,
          spawnProcess: () => proc,
          ...callbacks,
        });
        return bridgeInstance;
      },
    });

    await daemon.start();
    CLEANUPS.push(() => daemon.stop());

    // readCodexDesktopThreads 仅预热元数据，绝不伪造假活动会话
    expect(daemon.getSnapshots()).toHaveLength(0);

    // 完成 initialize -> initialized -> thread/list 握手
    const initMsg = await waitFor(
      () => proc.sentMessages.find((m) => m['method'] === 'initialize'),
      'initialize RPC',
    );
    proc.pushFromServer({ jsonrpc: '2.0', id: initMsg['id'], result: { userAgent: 'vigil/test' } });
    await waitFor(
      () => proc.sentMessages.find((m) => m['method'] === 'thread/list'),
      'thread/list RPC',
    );
    proc.pushFromServer({ jsonrpc: '2.0', id: 2, result: { data: [] } });
    await waitFor(() => bridgeInstance?.isConnected() === true, 'bridge connected');

    // 1) thread/started（使用预热过的线程，不带 cwd 时自动回填预热的 cwd）
    proc.pushFromServer({
      jsonrpc: '2.0',
      method: 'thread/started',
      params: {
        thread: {
          id: 'thr-warm',
          status: { type: 'active' },
        },
      },
    });

    const startedSnap = await waitFor(
      () => daemon.getSnapshots().find((s) => s.sessionId === `${CODEX_APP_SESSION_PREFIX}thr-warm`),
      'Codex Desktop 会话出现在 LiveDaemon 快照',
    );
    expect(startedSnap.cwd).toBe('/Users/dev/warm-workspace');
    expect(startedSnap.projectName).toBe('warm-workspace');
    expect(startedSnap.terminal).toEqual(CODEX_DESKTOP_TERMINAL_HINT);

    // 2) item/tool/requestUserInput -> LiveDaemon & InteractionBroker 广播 interaction_prompt
    proc.pushFromServer({
      jsonrpc: '2.0',
      id: 77,
      method: 'item/tool/requestUserInput',
      params: {
        threadId: 'thr-warm',
        itemId: 'item-q1',
        questions: [
          {
            id: 'confirm_deploy',
            question: '是否继续部署？',
            options: [{ label: '继续' }, { label: '取消' }],
          },
        ],
      },
    });

    const promptMsg = await waitFor(
      () =>
        ipc.messages.find(
          (m): m is Extract<IpcServerMessage, { type: 'interaction_prompt' }> =>
            m.type === 'interaction_prompt',
        ),
      'UI 收到 interaction_prompt',
    );
    expect(promptMsg.request.sessionId).toBe(`${CODEX_APP_SESSION_PREFIX}thr-warm`);
    expect(promptMsg.request.terminal?.termBundleId).toBe(CODEX_APP_BUNDLE_ID);
    expect(daemon.getPendingInteractions()).toHaveLength(1);

    const waitingSnap = daemon
      .getSnapshots()
      .find((s) => s.sessionId === `${CODEX_APP_SESSION_PREFIX}thr-warm`);
    expect(waitingSnap?.liveState).toBe('waiting_user');

    // 3) serverRequest/resolved -> InteractionBroker.cancelExternalRequest 收口并广播 interaction_resolved
    proc.pushFromServer({
      jsonrpc: '2.0',
      method: 'serverRequest/resolved',
      params: {
        threadId: 'thr-warm',
        requestId: 77,
      },
    });

    const resolvedMsg = await waitFor(
      () =>
        ipc.messages.find(
          (m): m is Extract<IpcServerMessage, { type: 'interaction_resolved' }> =>
            m.type === 'interaction_resolved' && m.requestId === promptMsg.request.requestId,
        ),
      'UI 收到 interaction_resolved',
    );
    expect(resolvedMsg.action).toBe('fallback_native');
    expect(daemon.getPendingInteractions()).toHaveLength(0);

    const restoredSnap = daemon
      .getSnapshots()
      .find((s) => s.sessionId === `${CODEX_APP_SESSION_PREFIX}thr-warm`);
    expect(restoredSnap?.liveState).toBe('thinking');
    expect(restoredSnap?.waitingPrompt).toBeUndefined();
    // 外部解决后不应向 app-server 回写重复 JSON-RPC 响应
    expect(proc.sentMessages.some((m) => m['id'] === 77)).toBe(false);

    await daemon.stop();
    expect(proc.killSignals.length).toBeGreaterThanOrEqual(1);
  });

  it('RuntimeStateStore 跨 Daemon 重启恢复 terminal 路由与 dismissedCompletedWorkspaces，且不覆盖更新现场 terminal', async () => {
    const tmpDir = await makeTempDir('agentpulse-runtime-state-');
    const stateFilePath = path.join(tmpDir, 'runtime-sessions.json');
    let now = TS;
    const cwdCompleted = '/Users/dev/completed-ws';
    const cwdLive = '/Users/dev/live-ws';

    // --- 第一个 Daemon：记录 terminal 路由与已清理工作区 ---
    const ingestion1 = new ControllableIngestion();
    const daemon1 = new LiveDaemon({
      ingestion: ingestion1,
      ipc: new MockIpcWithSubscribers(),
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      runtimeStateStore: new RuntimeStateStore({
        filePath: stateFilePath,
        debounceMs: 10_000,
        now: () => now,
      }),
      now: () => now,
    });
    await daemon1.start();

    // 会话 1：完整结束的工作区（将被一键清理）
    ingestion1.emit({
      sessionId: 'sess-completed',
      agentType: 'pi',
      cwd: cwdCompleted,
      events: makeCompletedFacts('sess-completed', cwdCompleted, now - 5_000),
      warnings: [],
    });
    // 会话 2：有终端路由提示（persisted）
    ingestion1.emit({
      sessionId: 'sess-keep-route',
      agentType: 'pi',
      cwd: cwdLive,
      events: makeCompletedFacts('sess-keep-route', cwdLive, now - 2_000),
      warnings: [],
    });
    daemon1.handleBeacon({
      kind: 'tool_start',
      agentType: 'pi',
      sessionId: 'sess-keep-route',
      cwd: cwdLive,
      toolName: 'bash',
      terminal: { termProgram: 'tmux', tmuxPane: '%7' },
      ts: now - 1_000,
    });
    // 会话 3：用于验证不会覆盖现场更新的 terminal
    ingestion1.emit({
      sessionId: 'sess-newer-wins',
      agentType: 'pi',
      cwd: '/Users/dev/newer-ws',
      events: makeCompletedFacts('sess-newer-wins', '/Users/dev/newer-ws', now - 2_000),
      warnings: [],
    });
    daemon1.handleBeacon({
      kind: 'tool_start',
      agentType: 'pi',
      sessionId: 'sess-newer-wins',
      cwd: '/Users/dev/newer-ws',
      toolName: 'bash',
      terminal: { termProgram: 'tmux', tmuxPane: '%11' },
      ts: now - 1_000,
    });

    expect(daemon1.clearCompletedWorkspaces()).toBe(1);
    expect(daemon1.getWorkspaces().some((ws) => ws.cwd === cwdCompleted)).toBe(false);

    await daemon1.stop();

    const savedRaw = JSON.parse(await readFile(stateFilePath, 'utf8')) as {
      sessions: Record<string, { terminal?: { tmuxPane?: string } }>;
      dismissedCompletedWorkspaces: Record<string, number>;
    };
    expect(savedRaw.sessions['sess-keep-route']?.terminal?.tmuxPane).toBe('%7');
    expect(Object.keys(savedRaw.dismissedCompletedWorkspaces)).toHaveLength(1);

    // --- 第二个 Daemon：重启恢复 ---
    now += 30_000;
    const ingestion2 = new ControllableIngestion();
    const daemon2 = new LiveDaemon({
      ingestion: ingestion2,
      ipc: new MockIpcWithSubscribers(),
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      runtimeStateFilePath: stateFilePath,
      now: () => now,
    });
    await daemon2.start();
    CLEANUPS.push(() => daemon2.stop());

    // 1) 重建 sess-completed（replay reset 保持历史时间）：应保持被清理状态，不重新弹出
    ingestion2.emit({
      sessionId: 'sess-completed',
      agentType: 'pi',
      cwd: cwdCompleted,
      reset: true,
      events: makeCompletedFacts('sess-completed', cwdCompleted, TS - 5_000),
      warnings: [],
    });
    expect(daemon2.getWorkspaces().some((ws) => ws.cwd === cwdCompleted)).toBe(false);

    // 2) 重建 sess-keep-route（仅 Layer 1 batch，无 terminal 字段）：自动回填持久化 terminal
    ingestion2.emit({
      sessionId: 'sess-keep-route',
      agentType: 'pi',
      cwd: cwdLive,
      reset: true,
      events: makeCompletedFacts('sess-keep-route', cwdLive, TS - 2_000),
      warnings: [],
    });
    const restoredRouteSnap = daemon2
      .getSnapshots()
      .find((s) => s.sessionId === 'sess-keep-route');
    expect(restoredRouteSnap?.terminal).toEqual({ termProgram: 'tmux', tmuxPane: '%7' });

    // 3) 先收到带更新 terminal(%99) 的 beacon，再收到 batch：绝不回退成旧的 %11
    daemon2.handleBeacon({
      kind: 'tool_start',
      agentType: 'pi',
      sessionId: 'sess-newer-wins',
      cwd: '/Users/dev/newer-ws',
      toolName: 'bash',
      terminal: { termProgram: 'tmux', tmuxPane: '%99' },
      ts: now,
    });
    ingestion2.emit({
      sessionId: 'sess-newer-wins',
      agentType: 'pi',
      cwd: '/Users/dev/newer-ws',
      events: makeCompletedFacts('sess-newer-wins', '/Users/dev/newer-ws', now),
      warnings: [],
    });
    const newerSnap = daemon2
      .getSnapshots()
      .find((s) => s.sessionId === 'sess-newer-wins');
    expect(newerSnap?.terminal).toEqual({ termProgram: 'tmux', tmuxPane: '%99' });
  });

  it('LiveDaemon 定时调用 verifyAndRepairHooks() 且异常仅记录日志不崩溃', async () => {
    const logs: string[] = [];
    let callCount = 0;
    const mockSourceRegistry = {
      verifyAndRepairHooks: vi.fn(async () => {
        callCount += 1;
        if (callCount === 1) {
          throw new Error('simulated repair error');
        }
        return { piBeaconUpgraded: false, repairedSources: [] };
      }),
    };

    const daemon = new LiveDaemon({
      ingestion: new ControllableIngestion(),
      ipc: new MockIpcWithSubscribers(),
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      sourceRegistry: mockSourceRegistry,
      verifyHooksIntervalMs: 30,
      onLog: (msg) => logs.push(msg),
    });

    await daemon.start();
    CLEANUPS.push(() => daemon.stop());

    await waitFor(() => callCount >= 2, 'verifyAndRepairHooks 多次触发', 2000);
    expect(logs.some((line) => line.includes('verifyAndRepairHooks failed: simulated repair error'))).toBe(
      true,
    );
  });

  it('clientFocusState 超过 10 分钟或全部 UI 断连后自动失效，不再误触发前台退让', async () => {
    let now = TS;
    const ipc = new MockIpcWithSubscribers();
    const daemon = new LiveDaemon({
      ingestion: new ControllableIngestion(),
      ipc,
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      paneFocusProber: {
        isTmuxPaneFocused: async () => true,
      },
      now: () => now,
    });

    await daemon.start();
    CLEANUPS.push(() => daemon.stop());

    // 上报活跃聚焦态（updatedAt = TS）
    ipc.handlers?.onClientFocusState?.({
      frontmostBundleId: 'com.mitchellh.ghostty',
      frontmostAppName: 'Ghostty',
      deferralMode: 'all',
      updatedAt: now,
    });

    // 1) 未过期时，匹配前台终端会触发 foreground deferral
    const deferred = await daemon.handleInteractionRequest(
      {
        requestId: 'req-fresh-focus',
        kind: 'permission',
        agentType: 'pi',
        sessionId: 'sess-focus',
        cwd: '/Users/dev/focus',
        projectName: 'focus',
        toolName: 'bash',
        command: 'echo hi',
        terminal: { termProgram: 'ghostty', tmuxPane: '%1' },
        createdAt: now,
        expiresAt: now + 60_000,
      },
      { hasSubscribers: true },
    );
    expect(deferred.action).toBe('fallback_native');
    expect(deferred.reason).toContain('foreground_host:');

    // 2) 超过 10 分钟后 clientFocusState 过期，不再误退让，改为正常下发 interaction_prompt
    now += 10 * 60 * 1000 + 1;
    const pendingAfterExpiry = daemon.handleInteractionRequest(
      {
        requestId: 'req-expired-focus',
        kind: 'permission',
        agentType: 'pi',
        sessionId: 'sess-focus',
        cwd: '/Users/dev/focus',
        projectName: 'focus',
        toolName: 'bash',
        command: 'echo hi',
        terminal: { termProgram: 'ghostty', tmuxPane: '%1' },
        createdAt: now,
        expiresAt: now + 60_000,
      },
      { hasSubscribers: true },
    );

    const promptAfterExpiry = await waitFor(
      () =>
        ipc.messages.find(
          (m): m is Extract<IpcServerMessage, { type: 'interaction_prompt' }> =>
            m.type === 'interaction_prompt' && m.request.requestId === 'req-expired-focus',
        ),
      '过期后应正常弹出 interaction_prompt',
    );
    expect(promptAfterExpiry.request.requestId).toBe('req-expired-focus');
    daemon.handleInteractionResponse({ requestId: 'req-expired-focus', action: 'allow' });
    expect((await pendingAfterExpiry).action).toBe('allow');

    // 3) 真实 UnixSocketServer 最后一个 UI 客户端断开后，checkStalled 清理残留 clientFocusState
    const socketDir = await makeTempDir('agentpulse-focus-ipc-');
    const socketPath = path.join(socketDir, 'pulse.sock');
    const server = new UnixSocketServer({ socketPath });
    const ipcDaemon = new LiveDaemon({
      ingestion: new ControllableIngestion(),
      ipc: server,
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      paneFocusProber: {
        isTmuxPaneFocused: async () => true,
      },
      now: () => now,
    });
    await ipcDaemon.start();
    CLEANUPS.push(() => ipcDaemon.stop());

    const ui1 = new UnixSocketClient({ socketPath, autoSubscribe: true, reconnect: false });
    const ui1Msgs: IpcServerMessage[] = [];
    ui1.onMessage((msg) => ui1Msgs.push(msg));
    await ui1.connect();
    await waitFor(() => ui1Msgs.find((m) => m.type === 'snapshot'), 'ui1 收到 snapshot');
    ui1.send({
      type: 'client_focus_state',
      state: {
        frontmostBundleId: 'com.mitchellh.ghostty',
        frontmostAppName: 'Ghostty',
        deferralMode: 'all',
        updatedAt: now,
      },
    });
    await waitFor(() => server.getSubscriberCount() === 1, 'ui1 已订阅');
    // 给 server 处理 client_focus_state 留一个微任务窗口
    await new Promise((resolve) => setTimeout(resolve, 40));

    // ui1 断开 -> 最后一个订阅者退出 -> checkStalled 清理陈旧焦点态
    ui1.close();
    await waitFor(() => server.getSubscriberCount() === 0, 'ui1 断连');
    ipcDaemon.checkStalled();

    // ui2 重连但不上报 client_focus_state：不应继承 ui1 的陈旧前台焦点态
    const ui2 = new UnixSocketClient({ socketPath, autoSubscribe: true, reconnect: false });
    const ui2Msgs: IpcServerMessage[] = [];
    ui2.onMessage((msg) => ui2Msgs.push(msg));
    CLEANUPS.push(() => ui2.close());
    await ui2.connect();
    await waitFor(() => ui2Msgs.find((m) => m.type === 'snapshot'), 'ui2 收到 snapshot');

    const reqAfterReconnect = ipcDaemon.handleInteractionRequest(
      {
        requestId: 'req-after-ui-disconnect',
        kind: 'permission',
        agentType: 'pi',
        sessionId: 'sess-focus-2',
        cwd: '/Users/dev/focus-2',
        projectName: 'focus-2',
        toolName: 'bash',
        command: 'echo hi',
        terminal: { termProgram: 'ghostty', tmuxPane: '%1' },
        createdAt: now,
        expiresAt: now + 60_000,
      },
      { hasSubscribers: true },
    );

    const promptOnUi2 = await waitFor(
      () =>
        ui2Msgs.find(
          (m): m is Extract<IpcServerMessage, { type: 'interaction_prompt' }> =>
            m.type === 'interaction_prompt' && m.request.requestId === 'req-after-ui-disconnect',
        ),
      'ui2 收到 interaction_prompt（未继承 ui1 陈旧焦点态）',
    );
    expect(promptOnUi2.request.requestId).toBe('req-after-ui-disconnect');
    ipcDaemon.handleInteractionResponse({ requestId: 'req-after-ui-disconnect', action: 'allow' });
    expect((await reqAfterReconnect).action).toBe('allow');
  });

  it('mountedAGY 4s 防抖：Electron DOM 重渲染瞬间空列表不误丢退让，超时或切出 AGY 后恢复失效', async () => {
    let now = TS;
    const ipc = new MockIpcWithSubscribers();
    const ingestion = new ControllableIngestion();
    const daemon = new LiveDaemon({
      ingestion,
      ipc,
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      now: () => now,
    });
    await daemon.start();
    CLEANUPS.push(() => daemon.stop());

    // 建立 2 个活跃 AGY 会话，若 mountedAntigravitySessionIds 为空则会 Fail-Open 不退让
    for (const sid of ['conv-1', 'conv-2']) {
      ingestion.emit({
        sessionId: sid,
        agentType: 'antigravity',
        cwd: `/Users/dev/${sid}`,
        events: [
          {
            kind: 'session_meta',
            id: `m-${sid}`,
            parentId: null,
            ts: now,
            sessionId: sid,
            cwd: `/Users/dev/${sid}`,
            agentType: 'antigravity',
          },
          {
            kind: 'user_prompt',
            id: `p-${sid}`,
            parentId: null,
            ts: now + 1,
            text: 'hi',
          },
        ],
        warnings: [],
      });
    }

    // 1) 上报 AGY 前台 + mounted=['conv-1']
    ipc.handlers?.onClientFocusState?.({
      frontmostBundleId: 'com.google.antigravity',
      frontmostAppName: 'Antigravity',
      mountedAntigravitySessionIds: ['conv-1'],
      deferralMode: 'all',
      updatedAt: now,
    });

    // 2) 1.5s 后 Electron DOM 重渲染上报空数组 []（仍在 4s 防抖窗口内）-> 保留 conv-1 退让
    now += 1_500;
    ipc.handlers?.onClientFocusState?.({
      frontmostBundleId: 'com.google.antigravity',
      frontmostAppName: 'Antigravity',
      mountedAntigravitySessionIds: [],
      deferralMode: 'all',
      updatedAt: now,
    });

    const debouncedDecision = await daemon.handleInteractionRequest(
      {
        requestId: 'req-agy-debounce',
        kind: 'permission',
        origin: 'vigil_policy_hook',
        presentationMode: 'policy_gate',
        agentType: 'antigravity',
        sessionId: 'conv-1',
        cwd: '/Users/dev/conv-1',
        projectName: 'conv-1',
        toolName: 'run_command',
        command: 'echo hi',
        createdAt: now,
        expiresAt: now + 60_000,
      },
      { hasSubscribers: true },
    );
    expect(debouncedDecision).toEqual({
      requestId: 'req-agy-debounce',
      action: 'fallback_native',
      reason: 'foreground_host:antigravity_mounted_panel',
    });

    // 3) 超过 4s 后仍上报空数组 [] -> 防抖过期，多会话 Fail-Open 弹窗
    now += 3_000;
    ipc.handlers?.onClientFocusState?.({
      frontmostBundleId: 'com.google.antigravity',
      frontmostAppName: 'Antigravity',
      mountedAntigravitySessionIds: [],
      deferralMode: 'all',
      updatedAt: now,
    });

    const expiredPending = daemon.handleInteractionRequest(
      {
        requestId: 'req-agy-expired-empty',
        kind: 'permission',
        agentType: 'antigravity',
        sessionId: 'conv-1',
        cwd: '/Users/dev/conv-1',
        projectName: 'conv-1',
        toolName: 'run_command',
        command: 'echo hi',
        createdAt: now,
        expiresAt: now + 60_000,
      },
      { hasSubscribers: true },
    );
    await waitFor(
      () =>
        ipc.messages.find(
          (m) => m.type === 'interaction_prompt' && m.request.requestId === 'req-agy-expired-empty',
        ),
      '4s 防抖过期后应正常弹窗',
    );
    daemon.handleInteractionResponse({ requestId: 'req-agy-expired-empty', action: 'allow' });
    expect((await expiredPending).action).toBe('allow');

    // 4) 重新挂载 conv-1，再切出 AGY 到 Chrome -> lastNonEmptyMountedAgy 立即清空，切回 AGY 带 [] 不得复活
    ipc.handlers?.onClientFocusState?.({
      frontmostBundleId: 'com.google.antigravity',
      frontmostAppName: 'Antigravity',
      mountedAntigravitySessionIds: ['conv-1'],
      deferralMode: 'all',
      updatedAt: now,
    });
    now += 500;
    ipc.handlers?.onClientFocusState?.({
      frontmostBundleId: 'com.google.Chrome',
      frontmostAppName: 'Google Chrome',
      mountedAntigravitySessionIds: [],
      deferralMode: 'all',
      updatedAt: now,
    });
    now += 500;
    ipc.handlers?.onClientFocusState?.({
      frontmostBundleId: 'com.google.antigravity',
      frontmostAppName: 'Antigravity',
      mountedAntigravitySessionIds: [],
      deferralMode: 'all',
      updatedAt: now,
    });

    const afterSwitchPending = daemon.handleInteractionRequest(
      {
        requestId: 'req-agy-after-switch',
        kind: 'permission',
        agentType: 'antigravity',
        sessionId: 'conv-1',
        cwd: '/Users/dev/conv-1',
        projectName: 'conv-1',
        toolName: 'run_command',
        command: 'echo hi',
        createdAt: now,
        expiresAt: now + 60_000,
      },
      { hasSubscribers: true },
    );
    await waitFor(
      () =>
        ipc.messages.find(
          (m) => m.type === 'interaction_prompt' && m.request.requestId === 'req-agy-after-switch',
        ),
      '切出 AGY 后再切回且 mounted=[] 不得复活旧面板缓存',
    );
    daemon.handleInteractionResponse({ requestId: 'req-agy-after-switch', action: 'allow' });
    expect((await afterSwitchPending).action).toBe('allow');
  });
});
