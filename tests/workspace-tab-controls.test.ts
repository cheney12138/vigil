import { mkdtemp, rm } from 'node:fs/promises';
import { createConnection } from 'node:net';
import type { Socket } from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { UnixSocketServer } from '../src/adapters/ipc/index.js';
import { LiveDaemon } from '../src/app/live-daemon.js';
import {
  buildWorkspaceSummaries,
  SessionEngine,
  type WorkWaveSessionInput,
} from '../src/domain/index.js';
import type {
  Episode,
  FactEvent,
  HealthLevel,
  L2DiagnosisRequest,
  LifecycleState,
  RuleAlert,
  SemanticAnnotation,
  SessionProjection,
  SessionSummary,
  TurnProjection,
} from '../src/domain/types.js';
import type {
  BeaconEvent,
  ExternalTaskResolverPort,
  IpcServerHandlers,
  IpcServerMessage,
  IpcServerPort,
  LiveFactsBatch,
  LiveIngestionPort,
  SemanticDiagnoserPort,
  SessionEnginePort,
} from '../src/ports/index.js';

const BASE_TS = 1_735_000_000_000;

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

class MockEngine implements SessionEnginePort {
  readonly facts = new Map<string, FactEvent>();
  annotations: SemanticAnnotation[] = [];
  episodes: Episode[] = [];
  turns: TurnProjection[] = [];
  alerts: RuleAlert[] = [];
  pendingL2Triggers: L2DiagnosisRequest[] = [];
  lifecycleState: LifecycleState = 'idle';
  health: HealthLevel = 'healthy';
  currentTurnPrompt = '';
  sessionId = 'sess-1';
  agentType = 'pi';
  cwd = '/Users/dev/project-1';

  append(event: FactEvent): void {
    if (this.facts.has(event.id)) {
      return;
    }
    this.facts.set(event.id, event);
    if (event.kind === 'session_meta') {
      this.sessionId = event.sessionId;
      this.cwd = event.cwd;
      this.agentType = event.agentType;
    }
    if (event.kind === 'user_prompt') {
      this.lifecycleState = 'thinking';
      this.currentTurnPrompt = event.text;
    }
    if (event.kind === 'action_started') {
      this.lifecycleState = 'executing_tool';
    }
    if (event.kind === 'action_finished') {
      this.lifecycleState = 'thinking';
    }
    if (event.kind === 'lifecycle') {
      this.lifecycleState = event.state;
    }
  }

  appendAll(events: readonly FactEvent[]): void {
    for (const event of events) {
      this.append(event);
    }
  }

  attachAnnotation(annotation: SemanticAnnotation): SemanticAnnotation {
    const verified: SemanticAnnotation = {
      ...annotation,
      verificationStatus: annotation.citedFactIds.length === 0 ? 'rejected_hallucination' : 'accepted',
    };
    this.annotations = [...this.annotations.filter((item) => item.id !== verified.id), verified];
    return verified;
  }

  getFactById(factId: string): FactEvent | undefined {
    return this.facts.get(factId);
  }

  getProjection(): SessionProjection {
    return {
      sessionId: this.sessionId,
      agentType: this.agentType,
      cwd: this.cwd,
      lifecycleState: this.lifecycleState,
      health: this.health,
      currentTurnPrompt: this.currentTurnPrompt,
      episodes: this.episodes,
      turns: this.turns,
      alerts: this.alerts,
      annotations: this.annotations,
      summary: { ...EMPTY_SUMMARY, totalFacts: this.facts.size },
      pendingL2Triggers: this.pendingL2Triggers,
    };
  }
}

class MockIngestion implements LiveIngestionPort {
  private onBatch: ((batch: LiveFactsBatch) => void) | undefined;

  async start(onBatch: (batch: LiveFactsBatch) => void): Promise<void> {
    this.onBatch = onBatch;
  }

  async stop(): Promise<void> {
    this.onBatch = undefined;
  }

  emit(batch: LiveFactsBatch): void {
    this.onBatch?.(batch);
  }
}

class MockIpc implements IpcServerPort {
  readonly socketPath = '/tmp/agentpulse-workspace-tabs-test.sock';
  readonly messages: IpcServerMessage[] = [];
  handlers: IpcServerHandlers | undefined;

  async start(handlers: IpcServerHandlers): Promise<void> {
    this.handlers = handlers;
  }

  broadcast(message: IpcServerMessage): void {
    this.messages.push(message);
  }

  async stop(): Promise<void> {
    this.handlers = undefined;
  }
}

class MockDiagnoser implements SemanticDiagnoserPort {
  readonly name = 'mock-diagnoser';

  async diagnose(request: L2DiagnosisRequest): Promise<SemanticAnnotation> {
    return {
      id: `ann-${request.episode.id}`,
      targetEpisodeId: request.episode.id,
      verdict: 'grounded_progress',
      confidence: 'high',
      citedFactIds: request.episode.factIds.slice(0, 1),
      verificationStatus: 'accepted',
      stageTitle: 'Mock stage',
      whatChanged: 'Updated file',
      decisionNote: 'Verified',
      oneLineSummary: 'Done',
      steeringPrompt: 'Continue',
      createdAt: BASE_TS,
    };
  }
}

function createDaemonHarness(
  initialNow = BASE_TS,
  options?: {
    readonly runtimeStateFilePath?: string;
    readonly evictIdleAfterMs?: number;
    readonly maxInactiveRecords?: number;
    readonly externalTaskResolvers?: readonly ExternalTaskResolverPort[];
  },
) {
  const ingestion = new MockIngestion();
  const ipc = new MockIpc();
  const diagnoser = new MockDiagnoser();
  let currentNow = initialNow;

  const daemon = new LiveDaemon({
    ingestion,
    ipc,
    diagnoser,
    createEngine: () => new MockEngine(),
    enableCommandSlo: false,
    ...(options?.runtimeStateFilePath !== undefined
      ? { runtimeStateFilePath: options.runtimeStateFilePath }
      : { runtimeStateStore: null }),
    ...(options?.evictIdleAfterMs !== undefined
      ? { evictIdleAfterMs: options.evictIdleAfterMs }
      : {}),
    ...(options?.maxInactiveRecords !== undefined
      ? { maxInactiveRecords: options.maxInactiveRecords }
      : {}),
    ...(options?.externalTaskResolvers !== undefined
      ? { externalTaskResolvers: options.externalTaskResolvers }
      : {}),
    now: () => currentNow,
  });

  return {
    daemon,
    ingestion,
    ipc,
    setNow(ts: number): void {
      currentNow = ts;
    },
    seedSession(options: {
      sessionId: string;
      cwd: string;
      ts: number;
      busy?: boolean;
    }): void {
      const { sessionId, cwd, ts, busy = false } = options;
      const sourcePath = `${cwd}/.pi/${sessionId}.jsonl`;
      currentNow = ts;
      const events: FactEvent[] = [
        {
          id: `${sessionId}-meta`,
          parentId: null,
          ts,
          kind: 'session_meta',
          sessionId,
          cwd,
          agentType: 'pi',
        },
        {
          id: `${sessionId}-prompt`,
          parentId: `${sessionId}-meta`,
          ts: ts + 100,
          kind: 'user_prompt',
          text: `Work on ${path.basename(cwd)}`,
        },
      ];
      if (!busy) {
        events.push({
          id: `${sessionId}-idle`,
          parentId: `${sessionId}-prompt`,
          ts: ts + 500,
          kind: 'lifecycle',
          state: 'idle',
        });
      }
      ingestion.emit({
        sessionId,
        agentType: 'pi',
        cwd,
        sourcePath,
        events,
        warnings: [],
      });
      const settledBeacon: BeaconEvent = {
        kind: busy ? 'user_prompt_submit' : 'agent_settled',
        agentType: 'pi',
        sessionId,
        sessionPath: sourcePath,
        cwd,
        ts: ts + 600,
      };
      ipc.handlers?.onBeacon(settledBeacon);
    },
  };
}

const tempDirs: string[] = [];
const servers: UnixSocketServer[] = [];
const daemons: LiveDaemon[] = [];
const sockets: Socket[] = [];

async function tempSocketPath(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'agentpulse-tabs-'));
  tempDirs.push(dir);
  return path.join(dir, 'pulse.sock');
}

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
      throw new Error(`Timed out waiting for ${label}`);
    }
    await delay(15);
  }
}

interface RawIpcClient {
  readonly socket: Socket;
  readonly messages: IpcServerMessage[];
  send(payload: unknown): void;
}

async function connectRawClient(socketPath: string): Promise<RawIpcClient> {
  const socket = createConnection(socketPath);
  sockets.push(socket);
  socket.setEncoding('utf8');

  const messages: IpcServerMessage[] = [];
  let buffer = '';

  socket.on('data', (chunk: string) => {
    buffer += chunk;
    let idx = buffer.indexOf('\n');
    while (idx !== -1) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (line.length > 0) {
        messages.push(JSON.parse(line) as IpcServerMessage);
      }
      idx = buffer.indexOf('\n');
    }
  });

  await new Promise<void>((resolve, reject) => {
    socket.once('connect', () => resolve());
    socket.once('error', reject);
  });

  return {
    socket,
    messages,
    send(payload: unknown): void {
      socket.write(`${JSON.stringify(payload)}\n`);
    },
  };
}

afterEach(async () => {
  for (const socket of sockets.splice(0)) {
    socket.destroy();
  }
  for (const daemon of daemons.splice(0)) {
    await daemon.stop();
  }
  for (const server of servers.splice(0)) {
    await server.stop();
  }
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe('workspace tab controls', () => {
  it('updateWorkspaceDisplayConfig clamps bounds and filters by idle retention and maxWorkspaces', async () => {
    const harness = createDaemonHarness(BASE_TS);
    daemons.push(harness.daemon);
    await harness.daemon.start();

    const now = BASE_TS + 120 * 60 * 1000;
    // 1 recent completed (5m ago) + 1 older completed (30m ago) + 5 more recent completed workspaces
    harness.seedSession({
      sessionId: 'sess-old',
      cwd: '/Users/dev/proj-old',
      ts: now - 30 * 60 * 1000 - 600,
    });
    for (let i = 1; i <= 5; i += 1) {
      harness.seedSession({
        sessionId: `sess-recent-${i}`,
        cwd: `/Users/dev/proj-recent-${i}`,
        ts: now - i * 60 * 1000 - 600,
      });
    }

    harness.setNow(now);

    // Default maxWorkspaces = 0 (unlimited): keeps all 6 completed workspaces within 120m retention
    expect(harness.daemon.getWorkspaces()).toHaveLength(6);
    expect(harness.daemon.getWorkspaces().map((ws) => ws.cwd)).toContain('/Users/dev/proj-old');

    // Explicitly cap maxWorkspaces to 4: keeps 4 most recent completed workspaces
    harness.ipc.messages.length = 0;
    harness.daemon.updateWorkspaceDisplayConfig({ maxWorkspaces: 4 });
    expect(harness.daemon.getWorkspaces()).toHaveLength(4);
    expect(harness.ipc.messages.at(-1)?.type).toBe('snapshot');

    // Restore unlimited via maxWorkspaces = 0 (keeps all 6 including 30m-old under 120m retention)
    harness.ipc.messages.length = 0;
    harness.daemon.updateWorkspaceDisplayConfig({ maxWorkspaces: 0 });
    expect(harness.daemon.getWorkspaces()).toHaveLength(6);
    expect(harness.daemon.getWorkspaces().map((ws) => ws.cwd)).toContain('/Users/dev/proj-old');
    expect(harness.ipc.messages.at(-1)?.type).toBe('snapshot');

    // Clamp positive maxWorkspaces below 2 -> 2
    harness.daemon.updateWorkspaceDisplayConfig({ maxWorkspaces: 1 });
    expect(harness.daemon.getWorkspaces()).toHaveLength(2);

    // Positive maxWorkspaces above 32 clamps to 32 (keeps all 6)
    harness.daemon.updateWorkspaceDisplayConfig({ maxWorkspaces: 100 });
    expect(harness.daemon.getWorkspaces()).toHaveLength(6);

    // Restore maxWorkspaces to 6 and shrink idleRetentionMinutes to 15 (30m-old workspace is hidden)
    harness.daemon.updateWorkspaceDisplayConfig({ maxWorkspaces: 6, idleRetentionMinutes: 15 });
    const after15m = harness.daemon.getWorkspaces();
    expect(after15m).toHaveLength(5);
    expect(after15m.map((ws) => ws.cwd)).not.toContain('/Users/dev/proj-old');

    // Clamp idleRetentionMinutes below 5 -> 5m (4m-old and 5m-old? 1m..4m stay, 5m+600ms is outside 5m)
    // Expand idleRetentionMinutes above 720 -> clamped to 720 (30m-old returns)
    harness.daemon.updateWorkspaceDisplayConfig({ idleRetentionMinutes: 1000 });
    expect(harness.daemon.getWorkspaces()).toHaveLength(6);
    expect(harness.daemon.getWorkspaces().map((ws) => ws.cwd)).toContain('/Users/dev/proj-old');

    // Setting same clamped values does not broadcast redundant snapshot
    harness.ipc.messages.length = 0;
    harness.daemon.updateWorkspaceDisplayConfig({ idleRetentionMinutes: 720, maxWorkspaces: 6 });
    expect(harness.ipc.messages).toHaveLength(0);
  });

  it('clearCompletedWorkspaces hides completed tabs, keeps busy tabs, and returns [] when all are completed', async () => {
    const harness = createDaemonHarness(BASE_TS);
    daemons.push(harness.daemon);
    await harness.daemon.start();

    harness.seedSession({
      sessionId: 'sess-busy',
      cwd: '/Users/dev/proj-busy',
      ts: BASE_TS + 1_000,
      busy: true,
    });
    harness.seedSession({
      sessionId: 'sess-done-1',
      cwd: '/Users/dev/proj-done-1',
      ts: BASE_TS + 2_000,
    });
    harness.seedSession({
      sessionId: 'sess-done-2',
      cwd: '/Users/dev/proj-done-2',
      ts: BASE_TS + 3_000,
    });

    expect(harness.daemon.getWorkspaces()).toHaveLength(3);

    harness.ipc.messages.length = 0;
    const cleared = harness.daemon.clearCompletedWorkspaces();
    expect(cleared).toBe(2);

    const remaining = harness.daemon.getWorkspaces();
    expect(remaining).toHaveLength(1);
    expect(remaining[0]?.cwd).toBe('/Users/dev/proj-busy');
    expect(remaining[0]?.isBusy).toBe(true);

    const snapshotBroadcast = harness.ipc.messages.find((msg) => msg.type === 'snapshot');
    expect(snapshotBroadcast).toBeDefined();
    if (snapshotBroadcast?.type === 'snapshot') {
      expect(snapshotBroadcast.workspaces).toHaveLength(1);
      expect(snapshotBroadcast.notch?.workspaceCount).toBe(1);
    }

    // Now finish the busy workspace and clear all completed workspaces: must return [] (no fallback resurrection)
    harness.ipc.handlers?.onBeacon({
      kind: 'agent_settled',
      agentType: 'pi',
      sessionId: 'sess-busy',
      sessionPath: '/Users/dev/proj-busy/.pi/sess-busy.jsonl',
      cwd: '/Users/dev/proj-busy',
      ts: BASE_TS + 5_000,
    });
    expect(harness.daemon.getWorkspaces().map((ws) => ws.cwd)).toEqual(['/Users/dev/proj-busy']);

    const clearedLast = harness.daemon.clearCompletedWorkspaces();
    expect(clearedLast).toBe(1);
    expect(harness.daemon.getWorkspaces()).toEqual([]);
  });

  it('automatically resurrects a cleared workspace when new activity arrives', async () => {
    const harness = createDaemonHarness(BASE_TS);
    daemons.push(harness.daemon);
    await harness.daemon.start();

    harness.seedSession({
      sessionId: 'sess-a',
      cwd: '/Users/dev/proj-a',
      ts: BASE_TS + 1_000,
    });
    harness.seedSession({
      sessionId: 'sess-b',
      cwd: '/Users/dev/proj-b',
      ts: BASE_TS + 2_000,
    });

    expect(harness.daemon.clearCompletedWorkspaces()).toBe(2);
    expect(harness.daemon.getWorkspaces()).toEqual([]);

    // New activity on proj-a resurrects only proj-a
    harness.setNow(BASE_TS + 10_000);
    harness.ipc.handlers?.onBeacon({
      kind: 'user_prompt_submit',
      agentType: 'pi',
      sessionId: 'sess-a',
      sessionPath: '/Users/dev/proj-a/.pi/sess-a.jsonl',
      cwd: '/Users/dev/proj-a',
      ts: BASE_TS + 10_000,
    });

    const workspacesWhileBusy = harness.daemon.getWorkspaces();
    expect(workspacesWhileBusy).toHaveLength(1);
    expect(workspacesWhileBusy[0]?.cwd).toBe('/Users/dev/proj-a');
    expect(workspacesWhileBusy[0]?.isBusy).toBe(true);

    // Even after proj-a settles again, proj-a stays visible while proj-b remains dismissed
    harness.setNow(BASE_TS + 12_000);
    harness.ipc.handlers?.onBeacon({
      kind: 'agent_settled',
      agentType: 'pi',
      sessionId: 'sess-a',
      sessionPath: '/Users/dev/proj-a/.pi/sess-a.jsonl',
      cwd: '/Users/dev/proj-a',
      ts: BASE_TS + 12_000,
    });

    const workspacesAfterSettle = harness.daemon.getWorkspaces();
    expect(workspacesAfterSettle).toHaveLength(1);
    expect(workspacesAfterSettle[0]?.cwd).toBe('/Users/dev/proj-a');
    expect(workspacesAfterSettle[0]?.isBusy).toBe(false);
  });

  it('UnixSocketServer parses workspace_display_config and clear_completed_workspaces with option callbacks', async () => {
    const socketPath = await tempSocketPath();
    const configs: Array<{ readonly idleRetentionMinutes?: number; readonly maxWorkspaces?: number }> = [];
    let clearedCount = 0;

    const server = new UnixSocketServer({
      socketPath,
      onWorkspaceDisplayConfig: (config) => {
        configs.push(config);
      },
      onClearCompletedWorkspaces: () => {
        clearedCount += 1;
      },
    });
    servers.push(server);

    await server.start({
      getSnapshot: () => [],
      onBeacon: () => {},
    });

    const client = await connectRawClient(socketPath);
    client.send({
      type: 'workspace_display_config',
      idleRetentionMinutes: 45,
      maxWorkspaces: 6,
    });
    client.send({
      type: 'workspace_display_config',
      idleRetentionMinutes: 'invalid',
      maxWorkspaces: 5,
    });
    client.send({ type: 'clear_completed_workspaces' });

    await waitFor(
      () =>
        client.messages.filter((msg) => msg.type === 'ack').length === 3
          ? true
          : false,
      'acks from UnixSocketServer',
    );

    expect(configs).toEqual([
      { idleRetentionMinutes: 45, maxWorkspaces: 6 },
      { maxWorkspaces: 5 },
    ]);
    expect(clearedCount).toBe(1);

    const acks = client.messages.filter(
      (msg): msg is Extract<IpcServerMessage, { type: 'ack' }> => msg.type === 'ack',
    );
    expect(acks.map((a) => [a.requestType, a.ok])).toEqual([
      ['workspace_display_config', true],
      ['workspace_display_config', true],
      ['clear_completed_workspaces', true],
    ]);
  });

  it('wires UnixSocketServer + LiveDaemon end-to-end for workspace tab IPC commands', async () => {
    const socketPath = await tempSocketPath();
    const server = new UnixSocketServer({ socketPath });
    servers.push(server);

    const ingestion = new MockIngestion();
    let now = BASE_TS + 60 * 60 * 1000;
    const daemon = new LiveDaemon({
      ingestion,
      ipc: server,
      diagnoser: new MockDiagnoser(),
      createEngine: () => new MockEngine(),
      enableCommandSlo: false,
      now: () => now,
    });
    daemons.push(daemon);
    await daemon.start();

    // Seed 5 completed workspaces (one 30m old, four recent)
    const emitCompleted = (sessionId: string, cwd: string, ts: number) => {
      ingestion.emit({
        sessionId,
        agentType: 'pi',
        cwd,
        sourcePath: `${cwd}/.pi/${sessionId}.jsonl`,
        events: [
          {
            id: `${sessionId}-meta`,
            parentId: null,
            ts,
            kind: 'session_meta',
            sessionId,
            cwd,
            agentType: 'pi',
          },
          {
            id: `${sessionId}-prompt`,
            parentId: `${sessionId}-meta`,
            ts: ts + 100,
            kind: 'user_prompt',
            text: `Task in ${path.basename(cwd)}`,
          },
          {
            id: `${sessionId}-idle`,
            parentId: `${sessionId}-prompt`,
            ts: ts + 200,
            kind: 'lifecycle',
            state: 'idle',
          },
        ],
        warnings: [],
      });
    };

    emitCompleted('s-old', '/Users/dev/ws-old', now - 30 * 60 * 1000);
    for (let i = 1; i <= 4; i += 1) {
      emitCompleted(`s-${i}`, `/Users/dev/ws-${i}`, now - i * 60 * 1000);
    }

    const client = await connectRawClient(socketPath);
    client.send({ type: 'subscribe' });

    const initialSnapshot = await waitFor(
      () =>
        client.messages.find(
          (msg): msg is Extract<IpcServerMessage, { type: 'snapshot' }> => msg.type === 'snapshot',
        ),
      'initial snapshot',
    );
    expect(initialSnapshot.workspaces).toHaveLength(5);

    // Restrict maxWorkspaces to 4 over IPC
    client.send({
      type: 'workspace_display_config',
      idleRetentionMinutes: 120,
      maxWorkspaces: 4,
    });

    const cappedSnapshot = await waitFor(
      () =>
        client.messages.find(
          (msg): msg is Extract<IpcServerMessage, { type: 'snapshot' }> =>
            msg.type === 'snapshot' && (msg.workspaces?.length ?? 0) === 4,
        ),
      'capped snapshot after workspace_display_config',
    );
    expect(cappedSnapshot.workspaces).toHaveLength(4);

    // Restore unlimited (maxWorkspaces = 0) over IPC
    const beforeExpandCount = client.messages.length;
    client.send({
      type: 'workspace_display_config',
      idleRetentionMinutes: 120,
      maxWorkspaces: 0,
    });

    const expandedSnapshot = await waitFor(
      () =>
        client.messages
          .slice(beforeExpandCount)
          .find(
            (msg): msg is Extract<IpcServerMessage, { type: 'snapshot' }> =>
              msg.type === 'snapshot' && (msg.workspaces?.length ?? 0) === 5,
          ),
      'expanded snapshot after workspace_display_config',
    );
    expect(expandedSnapshot.workspaces).toHaveLength(5);

    // Clear all completed workspaces over IPC
    client.send({ type: 'clear_completed_workspaces' });

    const clearedSnapshot = await waitFor(
      () =>
        client.messages.find(
          (msg): msg is Extract<IpcServerMessage, { type: 'snapshot' }> =>
            msg.type === 'snapshot' && (msg.workspaces?.length ?? -1) === 0,
        ),
      'cleared snapshot after clear_completed_workspaces',
    );
    expect(clearedSnapshot.workspaces).toEqual([]);
    expect(clearedSnapshot.notch?.workspaceCount).toBe(0);
  });

  it('~ 主目录被一键清理后，后台涌入 claude-code 瞬态 session_start->session_end 空壳会被即时销毁且不唤醒工作区，直到真实任务到来', async () => {
    const harness = createDaemonHarness(BASE_TS);
    daemons.push(harness.daemon);
    await harness.daemon.start();

    const homeCwd = '/Users/qianyuchen';
    harness.seedSession({
      sessionId: 'home-real-1',
      cwd: homeCwd,
      ts: BASE_TS + 1_000,
    });
    expect(harness.daemon.getWorkspaces().map((ws) => ws.cwd)).toEqual([homeCwd]);

    expect(harness.daemon.clearCompletedWorkspaces()).toBe(1);
    expect(harness.daemon.getWorkspaces()).toEqual([]);

    // 模拟后台每 40s 触发 claude-code 瞬态空壳：无事实、无真实活动，只有 SessionStart -> SessionEnd
    for (let i = 1; i <= 3; i += 1) {
      const t0 = BASE_TS + i * 40_000;
      const shellId = `claude-shell-${i}`;
      const shellPath = `${homeCwd}/.claude/projects/home/${shellId}.jsonl`;
      harness.setNow(t0);
      harness.ipc.handlers?.onBeacon({
        kind: 'session_start',
        agentType: 'claude-code',
        sessionId: shellId,
        sessionPath: shellPath,
        cwd: homeCwd,
        ts: t0,
      });
      // session_start 未结束前，Layer 2 也绝不把零轮次空壳挂回顶栏
      expect(harness.daemon.getWorkspaces()).toEqual([]);

      harness.setNow(t0 + 200);
      harness.ipc.handlers?.onBeacon({
        kind: 'session_end',
        agentType: 'claude-code',
        sessionId: shellId,
        sessionPath: shellPath,
        cwd: homeCwd,
        ts: t0 + 200,
      });
      // Layer 1 在 session_end 即刻销毁空壳记录，不留 29 个垃圾会话
      expect(
        harness.daemon.getSnapshots().some((snap) => snap.sessionId === shellId),
      ).toBe(false);
      expect(harness.daemon.getWorkspaces()).toEqual([]);
    }

    // 也覆盖无 sessionPath 的瞬态空壳（例如 codexapp 等只走 session_start->session_end）
    const codexShellId = 'codexapp:empty-shell';
    harness.setNow(BASE_TS + 200_000);
    harness.ipc.handlers?.onBeacon({
      kind: 'session_start',
      agentType: 'codex',
      sessionId: codexShellId,
      cwd: homeCwd,
      ts: BASE_TS + 200_000,
    });
    expect(harness.daemon.getWorkspaces()).toEqual([]);
    harness.ipc.handlers?.onBeacon({
      kind: 'session_end',
      agentType: 'codex',
      sessionId: codexShellId,
      cwd: homeCwd,
      ts: BASE_TS + 200_200,
    });
    expect(
      harness.daemon.getSnapshots().some((snap) => snap.sessionId === codexShellId),
    ).toBe(false);
    expect(harness.daemon.getWorkspaces()).toEqual([]);

    // 真实新任务（带 user_prompt_submit）到来时，~ 主目录正常唤醒
    harness.setNow(BASE_TS + 250_000);
    harness.ipc.handlers?.onBeacon({
      kind: 'user_prompt_submit',
      agentType: 'claude-code',
      sessionId: 'claude-real-new',
      sessionPath: `${homeCwd}/.claude/projects/home/claude-real-new.jsonl`,
      cwd: homeCwd,
      ts: BASE_TS + 250_000,
    });
    const resurrected = harness.daemon.getWorkspaces();
    expect(resurrected).toHaveLength(1);
    expect(resurrected[0]?.cwd).toBe(homeCwd);
    expect(resurrected[0]?.isBusy).toBe(true);
  });

  it('buildWorkspaceSummaries keeps pinned workspaces beyond idleWindowMs and maxWorkspaces', () => {
    const now = BASE_TS + 5 * 60 * 60 * 1000;
    const makeProjection = (sessionId: string, cwd: string, ts: number): WorkWaveSessionInput => {
      const engine = new SessionEngine();
      engine.appendAll([
        {
          id: `${sessionId}-meta`,
          parentId: null,
          ts,
          kind: 'session_meta',
          sessionId,
          cwd,
          agentType: 'pi',
        },
        {
          id: `${sessionId}-prompt`,
          parentId: `${sessionId}-meta`,
          ts: ts + 100,
          kind: 'user_prompt',
          text: `Task in ${path.basename(cwd)}`,
        },
        {
          id: `${sessionId}-idle`,
          parentId: `${sessionId}-prompt`,
          ts: ts + 200,
          kind: 'lifecycle',
          state: 'idle',
        },
      ]);
      return {
        sessionId,
        agentType: 'pi',
        cwd,
        projectName: path.basename(cwd),
        isActive: false,
        lastActivityAt: ts + 200,
        liveState: 'idle',
        headline: '空闲',
        projection: engine.getProjection(),
      };
    };

    const sessions = [
      // Expired (3h old > 2h idleWindowMs) and would be outside maxWorkspaces = 2
      makeProjection('s-pin-old', '/Users/dev/ws-pin-old', now - 3 * 60 * 60 * 1000),
      makeProjection('s-unpinned-1', '/Users/dev/ws-unpinned-1', now - 10 * 60 * 1000),
      makeProjection('s-unpinned-2', '/Users/dev/ws-unpinned-2', now - 5 * 60 * 1000),
      makeProjection('s-unpinned-3', '/Users/dev/ws-unpinned-3', now - 1 * 60 * 1000),
    ];

    const summaries = buildWorkspaceSummaries(sessions, {
      nowMs: now,
      idleWindowMs: 2 * 60 * 60 * 1000,
      maxWorkspaces: 2,
      pinnedWorkspaceIds: new Set(['/Users/dev/ws-pin-old']),
    });

    // Protected pinned workspace + remaining budget (2 - 1 = 1) for newest unpinned idle workspace
    expect(summaries.map((ws) => ws.id)).toEqual([
      '/Users/dev/ws-pin-old',
      '/Users/dev/ws-unpinned-3',
    ]);

    // When pinned workspaces exceed maxWorkspaces, all pinned workspaces still remain
    const manyPinned = buildWorkspaceSummaries(sessions, {
      nowMs: now,
      idleWindowMs: 2 * 60 * 60 * 1000,
      maxWorkspaces: 2,
      pinnedWorkspaceIds: new Set([
        '/Users/dev/ws-pin-old',
        '/Users/dev/ws-unpinned-1',
        '/Users/dev/ws-unpinned-2',
      ]),
    });
    expect(manyPinned.map((ws) => ws.id)).toEqual([
      '/Users/dev/ws-unpinned-2',
      '/Users/dev/ws-unpinned-1',
      '/Users/dev/ws-pin-old',
    ]);
  });

  it('UnixSocketServer parses and sanitizes pinnedWorkspaceIds in workspace_display_config', async () => {
    const socketPath = await tempSocketPath();
    const configs: Array<{
      readonly idleRetentionMinutes?: number;
      readonly maxWorkspaces?: number;
      readonly pinnedWorkspaceIds?: readonly string[];
    }> = [];

    const server = new UnixSocketServer({
      socketPath,
      onWorkspaceDisplayConfig: (config) => {
        configs.push(config);
      },
    });
    servers.push(server);

    await server.start({
      getSnapshot: () => [],
      onBeacon: () => {},
    });

    const client = await connectRawClient(socketPath);
    client.send({
      type: 'workspace_display_config',
      maxWorkspaces: 4,
      pinnedWorkspaceIds: ['  /Users/dev/proj-a  ', '', 'ext:TRA-1847', '/Users/dev/proj-a', 42],
    });
    client.send({
      type: 'workspace_display_config',
      pinnedWorkspaceIds: 'not-an-array',
      maxWorkspaces: 3,
    });
    client.send({
      type: 'workspace_display_config',
      pinnedWorkspaceIds: [],
    });

    await waitFor(
      () => client.messages.filter((msg) => msg.type === 'ack').length === 3,
      'acks for pinnedWorkspaceIds config',
    );

    expect(configs).toEqual([
      { maxWorkspaces: 4, pinnedWorkspaceIds: ['/Users/dev/proj-a', 'ext:TRA-1847'] },
      { maxWorkspaces: 3 },
      { pinnedWorkspaceIds: [] },
    ]);
  });

  it('LiveDaemon protects pinned workspaces across clearCompletedWorkspaces, checkStalled eviction/LRU, unpin, and restart', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'agentpulse-pin-state-'));
    tempDirs.push(dir);
    const stateFilePath = path.join(dir, 'runtime-sessions.json');

    const harness = createDaemonHarness(BASE_TS, {
      runtimeStateFilePath: stateFilePath,
      evictIdleAfterMs: 45 * 60 * 1000,
      maxInactiveRecords: 2,
    });
    daemons.push(harness.daemon);
    await harness.daemon.start();

    // Seed normal completed workspace + external-task completed workspace + 3 newer unpinned completed workspaces
    harness.seedSession({
      sessionId: 'sess-pin-cwd',
      cwd: '/Users/dev/proj-pinned',
      ts: BASE_TS + 1_000,
    });

    // Seed an external-task workspace (task:TRA-1847)
    const extCwd = '/Users/dev/workspaces/tra-1847';
    harness.ingestion.emit({
      sessionId: 'sess-pin-ext',
      agentType: 'pi',
      cwd: extCwd,
      sourcePath: `${extCwd}/.pi/sess-pin-ext.jsonl`,
      events: [
        {
          id: 'ext-meta',
          parentId: null,
          ts: BASE_TS + 2_000,
          kind: 'session_meta',
          sessionId: 'sess-pin-ext',
          cwd: extCwd,
          agentType: 'pi',
        },
        {
          id: 'ext-prompt',
          parentId: 'ext-meta',
          ts: BASE_TS + 2_100,
          kind: 'user_prompt',
          text: 'TRA-1847 fix background worker',
        },
        {
          id: 'ext-idle',
          parentId: 'ext-prompt',
          ts: BASE_TS + 2_500,
          kind: 'lifecycle',
          state: 'idle',
        },
      ],
      warnings: [],
    });
    harness.ipc.handlers?.onBeacon({
      kind: 'agent_settled',
      agentType: 'pi',
      sessionId: 'sess-pin-ext',
      sessionPath: `${extCwd}/.pi/sess-pin-ext.jsonl`,
      cwd: extCwd,
      ts: BASE_TS + 2_600,
    });
    // Attach externalTask metadata on the SessionRecord and resolve its workspace id
    const recordsMap = (
      harness.daemon as unknown as {
        records: Map<string, { sessionId: string; externalTask?: unknown }>;
      }
    ).records;
    const extRecord = [...recordsMap.values()].find((r) => r.sessionId === 'sess-pin-ext');
    expect(extRecord).toBeDefined();
    extRecord!.externalTask = {
      provider: 'ext',
      issueId: 'issue-1847',
      identifier: 'TRA-1847',
      title: 'Fix background worker',
    };

    for (let i = 1; i <= 3; i += 1) {
      harness.seedSession({
        sessionId: `sess-unpinned-${i}`,
        cwd: `/Users/dev/proj-unpinned-${i}`,
        ts: BASE_TS + 10_000 + i * 1_000,
      });
    }

    // Dismiss proj-pinned first, then pin both proj-pinned and ext:TRA-1847 -> proj-pinned must resurrect immediately
    harness.daemon.clearCompletedWorkspaces();
    expect(harness.daemon.getWorkspaces()).toEqual([]);

    harness.daemon.updateWorkspaceDisplayConfig({
      pinnedWorkspaceIds: ['/Users/dev/proj-pinned', 'ext:TRA-1847'],
    });
    const afterPin = harness.daemon.getWorkspaces();
    expect(afterPin.map((ws) => ws.id)).toEqual(['ext:TRA-1847', '/Users/dev/proj-pinned']);

    // Reseed an unpinned completed workspace and click clearCompletedWorkspaces -> pinned ones remain
    harness.seedSession({
      sessionId: 'sess-unpinned-4',
      cwd: '/Users/dev/proj-unpinned-4',
      ts: BASE_TS + 20_000,
    });
    const clearedCount = harness.daemon.clearCompletedWorkspaces();
    expect(clearedCount).toBe(1);
    expect(harness.daemon.getWorkspaces().map((ws) => ws.id)).toEqual([
      'ext:TRA-1847',
      '/Users/dev/proj-pinned',
    ]);

    // Advance 3 hours (> 2h idleWindowMs and > 45m evictIdleAfterMs) + run checkStalled()
    // First pass retires idle records to isActive = false; second pass enforces evictIdleAfterMs & LRU cap.
    const threeHoursLater = BASE_TS + 3 * 60 * 60 * 1000;
    harness.setNow(threeHoursLater);
    harness.daemon.checkStalled();
    harness.daemon.checkStalled();

    // Unpinned records are evicted, pinned records (including ext:TRA-1847) survive both evictIdleAfterMs and LRU cap
    const survivingSessionIds = new Set(harness.daemon.getSnapshots().map((s) => s.sessionId));
    expect(survivingSessionIds.has('sess-pin-cwd')).toBe(true);
    expect(survivingSessionIds.has('sess-pin-ext')).toBe(true);
    expect(survivingSessionIds.has('sess-unpinned-4')).toBe(false);
    expect(harness.daemon.getWorkspaces().map((ws) => ws.id)).toEqual([
      'ext:TRA-1847',
      '/Users/dev/proj-pinned',
    ]);

    // Stop daemon and verify pinnedWorkspaceIds persisted to runtime-sessions.json, then restart 2h later (> 30m maxAge)
    await harness.daemon.stop();
    const restartNow = threeHoursLater + 2 * 60 * 60 * 1000;
    const harness2 = createDaemonHarness(restartNow, {
      runtimeStateFilePath: stateFilePath,
      evictIdleAfterMs: 45 * 60 * 1000,
      maxInactiveRecords: 2,
    });
    daemons.push(harness2.daemon);
    await harness2.daemon.start();

    // Replay the old pinned session (5h old, past idleWindowMs): must still show up because pinnedWorkspaceIds restored!
    harness2.seedSession({
      sessionId: 'sess-pin-cwd',
      cwd: '/Users/dev/proj-pinned',
      ts: BASE_TS + 1_000,
    });
    harness2.setNow(restartNow);
    expect(harness2.daemon.getWorkspaces().map((ws) => ws.id)).toEqual(['/Users/dev/proj-pinned']);

    // Unpinning allows normal clearing and eviction
    harness2.daemon.updateWorkspaceDisplayConfig({ pinnedWorkspaceIds: [] });
    expect(harness2.daemon.clearCompletedWorkspaces()).toBe(1);
    expect(harness2.daemon.getWorkspaces()).toEqual([]);

    harness2.daemon.checkStalled();
    harness2.daemon.checkStalled();
    expect(harness2.daemon.getSnapshots().some((s) => s.sessionId === 'sess-pin-cwd')).toBe(false);
  });

  it('pinning a top-level external parent workspace immediately focuses it and refreshes child issueTree even while idle', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'vigil-pin-tree-refresh-'));
    tempDirs.push(tmpDir);
    const stateFilePath = path.join(tmpDir, 'runtime-sessions.json');
    let resolveCalls = 0;

    const fakeResolver: ExternalTaskResolverPort = {
      provider: 'multica',
      providerLabel: 'Multica',
      canResolve: () => true,
      async resolveTaskContext() {
        resolveCalls += 1;
        const issueTree =
          resolveCalls === 1
            ? [
                { id: 'root-2149', identifier: 'TRA-2149', title: '父需求', status: 'in_progress', depth: 0, ownership: 'others' as const },
                { id: 'sub-2150', identifier: 'TRA-2150', title: '研发子单', status: 'in_progress', parentIssueId: 'root-2149', depth: 1, ownership: 'others' as const },
              ]
            : [
                { id: 'root-2149', identifier: 'TRA-2149', title: '父需求', status: 'in_progress', depth: 0, ownership: 'others' as const },
                { id: 'sub-2150', identifier: 'TRA-2150', title: '研发子单', status: 'in_progress', parentIssueId: 'root-2149', depth: 1, ownership: 'others' as const },
                { id: 'sub-2153', identifier: 'TRA-2153', title: '前端子单', status: 'todo', parentIssueId: 'root-2149', depth: 1, ownership: 'others' as const },
              ];
        return {
          provider: 'multica',
          providerLabel: 'Multica',
          issueId: 'root-2149',
          identifier: 'TRA-2149',
          title: '父需求',
          rootIssueId: 'root-2149',
          rootIdentifier: 'TRA-2149',
          rootTitle: '父需求',
          ownership: 'others' as const,
          issueTree,
        };
      },
    };

    const harness = createDaemonHarness(BASE_TS, {
      runtimeStateFilePath: stateFilePath,
      externalTaskResolvers: [fakeResolver],
    });
    daemons.push(harness.daemon);
    await harness.daemon.start();

    harness.seedSession({
      sessionId: 'sess-ext-root',
      cwd: '/Users/dev/multica_workspaces/ws-1/aaaa1111/workdir',
      ts: BASE_TS + 1_000,
    });
    const recordsMap = (
      harness.daemon as unknown as {
        records: Map<string, { sessionId: string; externalTask?: unknown }>;
      }
    ).records;
    const extRecord = [...recordsMap.values()].find((r) => r.sessionId === 'sess-ext-root');
    expect(extRecord).toBeDefined();
    extRecord!.externalTask = {
      provider: 'multica',
      providerLabel: 'Multica',
      issueId: 'root-2149',
      identifier: 'TRA-2149',
      title: '父需求',
      rootIssueId: 'root-2149',
      rootIdentifier: 'TRA-2149',
      rootTitle: '父需求',
      ownership: 'others',
      issueTree: [
        { id: 'root-2149', identifier: 'TRA-2149', title: '父需求', status: 'in_progress', depth: 0, ownership: 'others' },
      ],
    };

    // Unpinned + ownership === 'others' -> notch pill excludes it under focusMineOnly
    expect(harness.daemon.getNotchPillState().workspaceCount).toBe(0);

    // Pin top-level parent -> immediately included in focused pill state AND triggers immediate issueTree refresh
    harness.daemon.updateWorkspaceDisplayConfig({
      pinnedWorkspaceIds: ['multica:TRA-2149'],
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(harness.daemon.getNotchPillState().workspaceCount).toBe(1);
    expect(resolveCalls).toBe(1);
    expect(
      harness.daemon.getWorkspaces()[0]?.externalTaskRequirement?.issueTree?.map((n) => n.identifier),
    ).toEqual(['TRA-2149', 'TRA-2150']);

    // Even after session goes idle (> 15m) and TTL (90s) elapses, checkStalled refreshes the pinned parent's child tree!
    harness.setNow(BASE_TS + 20 * 60 * 1000);
    harness.daemon.checkStalled();
    harness.daemon.checkStalled();
    await new Promise((r) => setTimeout(r, 30));
    expect(resolveCalls).toBeGreaterThanOrEqual(2);
    expect(
      harness.daemon.getWorkspaces()[0]?.externalTaskRequirement?.issueTree?.map((n) => n.identifier),
    ).toEqual(['TRA-2149', 'TRA-2150', 'TRA-2153']);
  });

  it('clearCompletedWorkspaces protects actively stalled and pending-interaction workspaces while clearing truly idle ones', async () => {
    const harness = createDaemonHarness(BASE_TS);
    daemons.push(harness.daemon);
    await harness.daemon.start();

    // 1) Stalled long-running Multica/Pi task (executing_tool + real checkStalled -> liveState = 'stalled')
    harness.seedSession({
      sessionId: 'sess-stalled-multica',
      cwd: '/Users/dev/multica-stalled',
      ts: BASE_TS + 1_000,
      busy: true,
    });
    harness.ingestion.emit({
      sessionId: 'sess-stalled-multica',
      agentType: 'pi',
      cwd: '/Users/dev/multica-stalled',
      sourcePath: '/Users/dev/multica-stalled/.pi/sess-stalled-multica.jsonl',
      events: [
        {
          id: 'sess-stalled-multica-tool',
          parentId: 'sess-stalled-multica-prompt',
          ts: BASE_TS + 2_000,
          kind: 'action_started',
          toolCallId: 'call-stalled-1',
          toolName: 'bash',
          actionCategory: 'probe',
          detail: 'python3 sync_data.py',
        },
      ],
      warnings: [],
    });
    harness.setNow(BASE_TS + 20 * 60_000);
    harness.daemon.checkStalled();
    expect(
      harness.daemon.getSnapshots().find((s) => s.sessionId === 'sess-stalled-multica')?.liveState,
    ).toBe('stalled');

    // 2) Truly idle completed workspace
    harness.seedSession({
      sessionId: 'sess-idle-done',
      cwd: '/Users/dev/proj-done',
      ts: BASE_TS + 20 * 60_000 + 1_000,
      busy: false,
    });

    const cleared = harness.daemon.clearCompletedWorkspaces();
    expect(cleared).toBe(1);
    const remainingIds = harness.daemon.getWorkspaces().map((ws) => ws.id);
    expect(remainingIds).toContain('/Users/dev/multica-stalled');
    expect(remainingIds).not.toContain('/Users/dev/proj-done');
  });
});
