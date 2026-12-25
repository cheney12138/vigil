import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  enqueueHeadlessSteeringSync,
  peekHeadlessSteeringSync,
} from '../../src/adapters/headless-steering/fs-steering-store.js';
import { UnixSocketClient } from '../../src/adapters/ipc/unix-socket-client.js';
import { UnixSocketServer } from '../../src/adapters/ipc/unix-socket-server.js';
import { MulticaIssueResolver } from '../../src/adapters/multica/issue-resolver.js';
import { multicaExternalTaskProvider } from '../../src/adapters/multica/provider.js';
import { LiveDaemon } from '../../src/app/live-daemon.js';
import {
  mergeExternalTaskContextPreservingHierarchy,
  registerExternalTaskProvider,
} from '../../src/domain/external-task.js';
import {
  classifyExternalTaskTerminalStatus,
  LifecycleFSM,
} from '../../src/domain/lifecycle-fsm.js';
import { SessionEngine } from '../../src/domain/session-engine.js';
import type { ExternalTaskContext, FactEvent } from '../../src/domain/types.js';
import type {
  ExternalTaskResolverPort,
  IpcServerMessage,
  LiveIngestionPort,
  SemanticDiagnoserPort,
  TraceRecorderPort,
} from '../../src/ports/index.js';

const WS_ID = '11111111-2222-3333-4444-555555555555';
const ISSUE_ID = 'aaaa1111-bbbb-2222-cccc-333333333101';
const MULTICA_CWD = `/Users/dev/multica_workspaces/${WS_ID}/abc123def/workdir`;

const cleanups: Array<() => Promise<void> | void> = [];

async function makeTempDir(prefix = 'vigil-zombie-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function waitFor(
  predicate: () => boolean,
  label: string,
  timeoutMs = 3_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

const noopIngestion: LiveIngestionPort = {
  start: async () => undefined,
  stop: async () => undefined,
};

const noopDiagnoser: SemanticDiagnoserPort = {
  name: 'noop',
  diagnose: async () => {
    throw new Error('unused');
  },
};

function makeFact(kind: string, extra: Record<string, unknown> = {}): FactEvent {
  return {
    id: `${kind}-${Math.random().toString(36).slice(2)}`,
    parentId: null,
    ts: 1,
    kind,
    ...extra,
  } as unknown as FactEvent;
}

function makeRichExternalTask(
  overrides: Partial<ExternalTaskContext> = {},
): ExternalTaskContext {
  return {
    provider: 'multica',
    providerLabel: 'Multica',
    workspaceId: WS_ID,
    issueId: ISSUE_ID,
    identifier: 'TRA-101',
    title: 'Zombie check task',
    status: 'in_progress',
    statusCategory: 'started',
    ownership: 'mine',
    rootIssueId: ISSUE_ID,
    rootIdentifier: 'TRA-101',
    issueTree: [
      {
        id: ISSUE_ID,
        identifier: 'TRA-101',
        title: 'Zombie check task',
        status: overrides.status ?? 'in_progress',
        statusCategory: overrides.statusCategory ?? 'started',
        depth: 0,
      },
    ],
    ...overrides,
  };
}

function makeTraceRecorder(): {
  readonly recorder: TraceRecorderPort;
  readonly events: Array<{ event: string; data?: Readonly<Record<string, unknown>> }>;
} {
  const events: Array<{ event: string; data?: Readonly<Record<string, unknown>> }> = [];
  return {
    events,
    recorder: {
      record(event, data) {
        events.push({ event, ...(data === undefined ? {} : { data }) });
      },
    },
  };
}

beforeEach(() => {
  registerExternalTaskProvider(multicaExternalTaskProvider);
});

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn !== undefined) {
      await fn();
    }
  }
});

describe('LifecycleFSM & classifyExternalTaskTerminalStatus', () => {
  it('normalizes assistant_note stopReason with trim and lowercase', () => {
    const fsm = new LifecycleFSM();
    fsm.apply(makeFact('user_prompt', { text: 'go' }));
    expect(fsm.apply(makeFact('assistant_note', { text: 'done', hasThinking: false, stopReason: ' STOP ' }))).toBe('idle');

    fsm.apply(makeFact('user_prompt', { text: 'go' }));
    expect(fsm.apply(makeFact('assistant_note', { text: 'done', hasThinking: false, stopReason: 'End_Turn' }))).toBe('idle');

    for (const reason of ['error', ' ERROR ', 'aborted', 'cancelled', 'CANCELED', 'interrupted', ' timeout ']) {
      fsm.apply(makeFact('user_prompt', { text: 'go' }));
      expect(
        fsm.apply(makeFact('assistant_note', { text: reason, hasThinking: false, stopReason: reason })),
      ).toBe('aborted');
    }

    // Non-terminal stopReason leaves current state untouched
    fsm.apply(makeFact('user_prompt', { text: 'go' }));
    expect(fsm.apply(makeFact('assistant_note', { text: 'partial', hasThinking: false, stopReason: 'length' }))).toBe('thinking');
  });

  it('classifies external task terminal statuses without false positives', () => {
    expect(classifyExternalTaskTerminalStatus('done')).toBe('completed');
    expect(classifyExternalTaskTerminalStatus('Completed')).toBe('completed');
    expect(classifyExternalTaskTerminalStatus(' closed ')).toBe('completed');
    expect(classifyExternalTaskTerminalStatus('resolved')).toBe('completed');
    expect(classifyExternalTaskTerminalStatus('custom', 'completed')).toBe('completed');

    expect(classifyExternalTaskTerminalStatus('canceled')).toBe('cancelled');
    expect(classifyExternalTaskTerminalStatus('CANCELLED')).toBe('cancelled');
    expect(classifyExternalTaskTerminalStatus('custom', 'canceled')).toBe('cancelled');
    expect(classifyExternalTaskTerminalStatus('cancelled', 'completed')).toBe('cancelled');

    for (const active of ['in_review', 'in_progress', 'todo', 'backlog', 'blocked', undefined, '']) {
      expect(classifyExternalTaskTerminalStatus(active)).toBeUndefined();
    }
    expect(classifyExternalTaskTerminalStatus('in_review', 'started')).toBeUndefined();
  });
});

describe('MulticaIssueResolver · closed/resolved & throttled onError', () => {
  it('treats closed/resolved as completed TTL and throttles CLI error callbacks', async () => {
    const dir = await makeTempDir();
    const configPath = path.join(dir, 'config.json');
    await writeFile(configPath, JSON.stringify({ workspace_id: WS_ID }), 'utf8');

    let nowMs = 1_000_000;
    const onError = vi.fn();
    let issueCalls = 0;

    const resolver = new MulticaIssueResolver({
      configPath,
      now: () => nowMs,
      onError,
      execCli: async (args) => {
        if (args[0] === 'workspace') {
          const err = Object.assign(new Error('Command timed out'), {
            killed: true,
            code: 'ETIMEDOUT',
          });
          throw err;
        }
        if (args[0] === 'issue' && args[1] === 'get') {
          issueCalls += 1;
          return JSON.stringify({
            id: ISSUE_ID,
            identifier: 'TRA-101',
            title: 'Resolved issue',
            status: 'closed',
          });
        }
        if (args[0] === 'issue' && args[1] === 'tree') {
          return JSON.stringify({
            id: ISSUE_ID,
            identifier: 'TRA-101',
            title: 'Resolved issue',
            status: 'resolved',
          });
        }
        throw new Error(`unexpected ${args.join(' ')}`);
      },
    });

    const ctx1 = await resolver.resolveTaskContext({ cwd: MULTICA_CWD, issueId: ISSUE_ID });
    expect(ctx1?.status).toBe('closed');
    expect(issueCalls).toBe(1);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({
        args: ['workspace', 'list', '--output', 'json'],
        isTimeout: true,
      }),
    );

    // 5 分钟后仍命中已完成长缓存（15 分钟），不会重复调用 issue get
    nowMs += 5 * 60_000;
    const ctx2 = await resolver.resolveTaskContext({ cwd: MULTICA_CWD, issueId: ISSUE_ID });
    expect(ctx2?.status).toBe('closed');
    expect(issueCalls).toBe(1);

    // 验证 60s 内同一命令前缀错误只上报一次
    const failing = new MulticaIssueResolver({
      configPath,
      now: () => nowMs,
      onError,
      execCli: async () => {
        throw new Error('non-zero exit');
      },
    });
    expect(await failing.resolveTaskContext({ cwd: MULTICA_CWD, issueId: 'other-1' })).toBeUndefined();
    nowMs += 20_000; // > NEGATIVE_TTL_MS(15s), < ERROR_LOG_COOLDOWN_MS(60s)
    expect(await failing.resolveTaskContext({ cwd: MULTICA_CWD, issueId: 'other-1' })).toBeUndefined();
    // workspace list was already logged at 1_000_000 and 1_300_000 (diff 300s > 60s), then suppressed at 1_320_000
    const workspaceErrors = onError.mock.calls.filter(
      (call) => (call[0] as { args: readonly string[] }).args[0] === 'workspace',
    );
    expect(workspaceErrors).toHaveLength(2);
  });
});

describe('LiveDaemon · Multica 远端终态复查与自动收口', () => {
  it('re-checks busy external task after 90s TTL and settles done/cancelled after 45s silence while clearing steering', async () => {
    const dir = await makeTempDir();
    const steeringDir = path.join(dir, 'steering');
    await mkdir(steeringDir, { recursive: true });
    const trace = makeTraceRecorder();
    const settledKeys: string[] = [];

    let nowMs = 10_000;
    let remoteTask: ExternalTaskContext = makeRichExternalTask({ status: 'in_progress', statusCategory: 'started' });
    const resolveCalls: string[] = [];

    const resolver: ExternalTaskResolverPort = {
      provider: 'multica',
      providerLabel: 'Multica',
      canResolve: () => true,
      async resolveTaskContext(input) {
        resolveCalls.push(`${nowMs}:${input.issueId ?? ''}`);
        return remoteTask;
      },
    };

    const socketPath = path.join(dir, 'vigil.sock');
    const daemon = new LiveDaemon({
      ingestion: noopIngestion,
      ipc: new UnixSocketServer({ socketPath }),
      diagnoser: noopDiagnoser,
      createEngine: () => new SessionEngine(),
      enableCodexAppServer: false,
      runtimeStateStore: null,
      homeDir: dir,
      steeringDir,
      externalTaskResolvers: [resolver],
      traceRecorder: trace.recorder,
      now: () => nowMs,
      stallTimeoutMs: 600_000,
      thinkingStallTimeoutMs: 600_000,
      onSessionSettled: (key) => settledKeys.push(key),
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());

    daemon.handleBeacon({
      kind: 'session_start',
      agentType: 'pi',
      sessionId: 'mc-1',
      cwd: MULTICA_CWD,
      ts: nowMs,
    });
    daemon.handleBeacon({
      kind: 'user_prompt_submit',
      agentType: 'pi',
      sessionId: 'mc-1',
      cwd: MULTICA_CWD,
      promptMessage: 'fix bug',
      ts: nowMs,
    });
    await waitFor(() => resolveCalls.length === 1, 'initial resolve');

    // 预置一条待消费 steering 指令
    enqueueHeadlessSteeringSync({
      cwd: MULTICA_CWD,
      sessionId: 'mc-1',
      mode: 'hard_brake',
      message: 'stop now',
      nowMs,
      steeringDir,
    });

    // 40s 后远端仍为 in_progress 且在 TTL 内 -> 不触发新查询，也不收口
    nowMs += 40_000;
    daemon.checkStalled();
    expect(resolveCalls).toHaveLength(1);
    expect(daemon.getSnapshots().find((s) => s.sessionId === 'mc-1')?.liveState).toBe('thinking');

    // 推进到 90s TTL 后，远端变为 in_review -> 触发复查，但绝不误杀 in_review
    nowMs += 55_000; // elapsed since lastActivity = 95_000
    remoteTask = makeRichExternalTask({ status: 'in_review', statusCategory: 'started' });
    daemon.checkStalled();
    await waitFor(() => resolveCalls.length === 2, 'recheck in_review');
    expect(daemon.getSnapshots().find((s) => s.sessionId === 'mc-1')?.liveState).toBe('thinking');
    expect(daemon.getSnapshots().find((s) => s.sessionId === 'mc-1')?.isActive).toBe(true);

    // 再过 90s，远端变为 done -> 复查返回后且静默 >=45s，立即自动收口为 idle 并清空 steering
    nowMs += 95_000;
    remoteTask = makeRichExternalTask({ status: 'done', statusCategory: 'completed' });
    daemon.checkStalled();
    await waitFor(
      () => daemon.getSnapshots().find((s) => s.sessionId === 'mc-1')?.liveState === 'idle',
      'auto-settle done -> idle',
    );
    const settled = daemon.getSnapshots().find((s) => s.sessionId === 'mc-1');
    expect(settled?.isActive).toBe(false);
    expect(settledKeys.length).toBeGreaterThanOrEqual(1);
    expect(
      peekHeadlessSteeringSync(MULTICA_CWD, {
        sessionId: 'mc-1',
        fallbackToCwdWildcard: false,
        steeringDir,
      }),
    ).toBeUndefined();
    expect(trace.events.some((e) => e.event === 'external_task_terminal_settled')).toBe(true);

    // 验证 cancelled 分支 -> aborted 且 <45s 宽限期内不误杀
    nowMs = 500_000;
    remoteTask = makeRichExternalTask({
      issueId: 'aaaa1111-bbbb-2222-cccc-333333333202',
      identifier: 'TRA-202',
      status: 'cancelled',
      statusCategory: 'canceled',
    });
    daemon.handleBeacon({
      kind: 'session_start',
      agentType: 'pi',
      sessionId: 'mc-cancel',
      cwd: MULTICA_CWD,
      ts: nowMs,
    });
    daemon.handleBeacon({
      kind: 'user_prompt_submit',
      agentType: 'pi',
      sessionId: 'mc-cancel',
      cwd: MULTICA_CWD,
      promptMessage: 'task to cancel',
      ts: nowMs,
    });
    await waitFor(() => resolveCalls.length === 4, 'resolve cancelled issue');
    // 刚活动 10s (<45s grace) 不收口
    nowMs += 10_000;
    daemon.checkStalled();
    expect(daemon.getSnapshots().find((s) => s.sessionId === 'mc-cancel')?.liveState).toBe('thinking');

    // 超过 45s 静默后自动收口为 aborted
    nowMs += 40_000;
    daemon.checkStalled();
    const cancelled = daemon.getSnapshots().find((s) => s.sessionId === 'mc-cancel');
    expect(cancelled?.liveState).toBe('aborted');
    expect(cancelled?.isActive).toBe(false);
  });

  it('matches terminal status from issueTree node when root status is absent', async () => {
    const dir = await makeTempDir();
    let nowMs = 10_000;
    const resolver: ExternalTaskResolverPort = {
      provider: 'multica',
      providerLabel: 'Multica',
      canResolve: () => true,
      async resolveTaskContext() {
        return {
          provider: 'multica',
          providerLabel: 'Multica',
          workspaceId: WS_ID,
          issueId: ISSUE_ID,
          identifier: 'TRA-101',
          ownership: 'mine',
          issueTree: [
            {
              id: ISSUE_ID,
              identifier: 'TRA-101',
              title: 'node done',
              status: 'resolved',
              depth: 0,
            },
          ],
        };
      },
    };
    const daemon = new LiveDaemon({
      ingestion: noopIngestion,
      ipc: new UnixSocketServer({ socketPath: path.join(dir, 'vigil.sock') }),
      diagnoser: noopDiagnoser,
      createEngine: () => new SessionEngine(),
      enableCodexAppServer: false,
      runtimeStateStore: null,
      homeDir: dir,
      externalTaskResolvers: [resolver],
      now: () => nowMs,
      stallTimeoutMs: 600_000,
      thinkingStallTimeoutMs: 600_000,
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());

    daemon.handleBeacon({
      kind: 'session_start',
      agentType: 'pi',
      sessionId: 'mc-tree',
      cwd: MULTICA_CWD,
      ts: nowMs,
    });
    daemon.handleBeacon({
      kind: 'user_prompt_submit',
      agentType: 'pi',
      sessionId: 'mc-tree',
      cwd: MULTICA_CWD,
      promptMessage: 'go',
      ts: nowMs,
    });
    await waitFor(
      () => (daemon.getSnapshots().find((s) => s.sessionId === 'mc-tree')?.externalTask?.issueTree?.length ?? 0) > 0,
      'tree hydrated',
    );
    nowMs += 46_000;
    daemon.checkStalled();
    const snap = daemon.getSnapshots().find((s) => s.sessionId === 'mc-tree');
    expect(snap?.liveState).toBe('idle');
    expect(snap?.isActive).toBe(false);
  });
});

describe('LiveDaemon · 死 hostPid 自动收口', () => {
  it('settles dead hostPid beacon-driven sessions after 30s grace (idle without tool, aborted with tool) and spares live/invalid pids', async () => {
    const dir = await makeTempDir();
    const steeringDir = path.join(dir, 'steering');
    await mkdir(steeringDir, { recursive: true });
    const trace = makeTraceRecorder();
    const settledKeys: string[] = [];
    const alivePids = new Set<number>([44444]);
    let nowMs = 100_000;

    const daemon = new LiveDaemon({
      ingestion: noopIngestion,
      ipc: new UnixSocketServer({ socketPath: path.join(dir, 'vigil.sock') }),
      diagnoser: noopDiagnoser,
      createEngine: () => new SessionEngine(),
      enableCodexAppServer: false,
      runtimeStateStore: null,
      homeDir: dir,
      steeringDir,
      traceRecorder: trace.recorder,
      now: () => nowMs,
      stallTimeoutMs: 600_000,
      thinkingStallTimeoutMs: 600_000,
      isPidAlive: (pid) => alivePids.has(pid),
      onSessionSettled: (key) => settledKeys.push(key),
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());

    // 1. Dead pid without active tool -> idle
    daemon.handleBeacon({
      kind: 'session_start',
      agentType: 'pi',
      sessionId: 'dead-no-tool',
      cwd: MULTICA_CWD,
      terminal: { hostPid: 22222 },
      ts: nowMs,
    });
    daemon.handleBeacon({
      kind: 'user_prompt_submit',
      agentType: 'pi',
      sessionId: 'dead-no-tool',
      cwd: MULTICA_CWD,
      promptMessage: 'hi',
      terminal: { hostPid: 22222 },
      ts: nowMs,
    });
    enqueueHeadlessSteeringSync({
      cwd: MULTICA_CWD,
      sessionId: 'dead-no-tool',
      mode: 'soft_inject',
      message: 'pending',
      nowMs,
      steeringDir,
    });

    // 2. Dead pid with active tool -> aborted
    daemon.handleBeacon({
      kind: 'session_start',
      agentType: 'pi',
      sessionId: 'dead-with-tool',
      cwd: MULTICA_CWD,
      terminal: { hostPid: 33333 },
      ts: nowMs,
    });
    daemon.handleBeacon({
      kind: 'tool_start',
      agentType: 'pi',
      sessionId: 'dead-with-tool',
      cwd: MULTICA_CWD,
      toolName: 'Bash',
      toolCallId: 'tc-dead',
      terminal: { hostPid: 33333 },
      ts: nowMs,
    });

    // 3. Alive pid -> must stay active
    daemon.handleBeacon({
      kind: 'session_start',
      agentType: 'pi',
      sessionId: 'alive-pid',
      cwd: MULTICA_CWD,
      terminal: { hostPid: 44444 },
      ts: nowMs,
    });
    daemon.handleBeacon({
      kind: 'user_prompt_submit',
      agentType: 'pi',
      sessionId: 'alive-pid',
      cwd: MULTICA_CWD,
      promptMessage: 'working',
      terminal: { hostPid: 44444 },
      ts: nowMs,
    });

    // 4. Invalid pid (<=1 or current process) -> must never be killed
    daemon.handleBeacon({
      kind: 'session_start',
      agentType: 'pi',
      sessionId: 'self-pid',
      cwd: MULTICA_CWD,
      terminal: { hostPid: process.pid },
      ts: nowMs,
    });
    daemon.handleBeacon({
      kind: 'user_prompt_submit',
      agentType: 'pi',
      sessionId: 'self-pid',
      cwd: MULTICA_CWD,
      promptMessage: 'self',
      terminal: { hostPid: process.pid },
      ts: nowMs,
    });

    // <30s grace -> none settled
    nowMs += 20_000;
    daemon.checkStalled();
    expect(daemon.getSnapshots().find((s) => s.sessionId === 'dead-no-tool')?.isActive).toBe(true);
    expect(daemon.getSnapshots().find((s) => s.sessionId === 'dead-with-tool')?.isActive).toBe(true);

    // >=30s grace -> dead ones settled, live & self spared
    nowMs += 15_000;
    daemon.checkStalled();
    const sNoTool = daemon.getSnapshots().find((s) => s.sessionId === 'dead-no-tool');
    const sWithTool = daemon.getSnapshots().find((s) => s.sessionId === 'dead-with-tool');
    const sAlive = daemon.getSnapshots().find((s) => s.sessionId === 'alive-pid');
    const sSelf = daemon.getSnapshots().find((s) => s.sessionId === 'self-pid');

    expect(sNoTool?.liveState).toBe('idle');
    expect(sNoTool?.isActive).toBe(false);
    expect(sWithTool?.liveState).toBe('aborted');
    expect(sWithTool?.isActive).toBe(false);
    expect(sWithTool?.activeTool).toBeUndefined();
    expect(sAlive?.liveState).toBe('thinking');
    expect(sAlive?.isActive).toBe(true);
    expect(sSelf?.liveState).toBe('thinking');
    expect(sSelf?.isActive).toBe(true);
    expect(settledKeys).toHaveLength(2);
    expect(
      peekHeadlessSteeringSync(MULTICA_CWD, {
        sessionId: 'dead-no-tool',
        fallbackToCwdWildcard: false,
        steeringDir,
      }),
    ).toBeUndefined();
    expect(trace.events.filter((e) => e.event === 'dead_host_pid_settled')).toHaveLength(2);
  });
});

describe('UnixSocketServer · session_force_settle 端到端 IPC', () => {
  it('force-settles exact sessionId, clears steering file, handles cwd-wide settle, and handles idle/missing cwd', async () => {
    const dir = await makeTempDir();
    const socketPath = path.join(dir, 'vigil.sock');
    const steeringDir = path.join(dir, 'steering');
    await mkdir(steeringDir, { recursive: true });
    const trace = makeTraceRecorder();
    const settledKeys: string[] = [];
    const repoCwd = '/work/demo-force-settle';

    const daemon = new LiveDaemon({
      ingestion: noopIngestion,
      ipc: new UnixSocketServer({ socketPath }),
      diagnoser: noopDiagnoser,
      createEngine: () => new SessionEngine(),
      enableCodexAppServer: false,
      runtimeStateStore: null,
      homeDir: dir,
      steeringDir,
      traceRecorder: trace.recorder,
      stallTimeoutMs: 600_000,
      thinkingStallTimeoutMs: 600_000,
      onSessionSettled: (key) => settledKeys.push(key),
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());

    daemon.handleBeacon({
      kind: 'session_start',
      agentType: 'pi',
      sessionId: 'fs-1',
      cwd: repoCwd,
      ts: 1_000,
    });
    daemon.handleBeacon({
      kind: 'tool_start',
      agentType: 'pi',
      sessionId: 'fs-1',
      cwd: repoCwd,
      toolName: 'Bash',
      toolCallId: 'tc-fs-1',
      ts: 1_100,
    });
    daemon.handleBeacon({
      kind: 'session_start',
      agentType: 'pi',
      sessionId: 'fs-2',
      cwd: `${repoCwd}/`,
      ts: 2_000,
    });
    daemon.handleBeacon({
      kind: 'user_prompt_submit',
      agentType: 'pi',
      sessionId: 'fs-2',
      cwd: `${repoCwd}/`,
      promptMessage: 'cwd wide',
      ts: 2_100,
    });

    enqueueHeadlessSteeringSync({
      cwd: repoCwd,
      sessionId: 'fs-1',
      mode: 'hard_brake',
      message: 'queued brake 1',
      nowMs: 1_200,
      steeringDir,
    });
    enqueueHeadlessSteeringSync({
      cwd: repoCwd,
      sessionId: 'fs-2',
      mode: 'soft_inject',
      message: 'queued soft 2',
      nowMs: 2_200,
      steeringDir,
    });
    enqueueHeadlessSteeringSync({
      cwd: repoCwd,
      mode: 'soft_inject',
      message: 'queued wildcard',
      nowMs: 2_300,
      steeringDir,
    });

    const client = new UnixSocketClient({ socketPath, reconnect: false });
    const received: IpcServerMessage[] = [];
    client.onMessage((msg) => received.push(msg));
    await client.connect();
    cleanups.push(() => client.close());
    client.send({ type: 'subscribe' });

    // 1. Exact sessionId force settle
    client.send({
      type: 'session_force_settle',
      requestId: 'req-fs-1',
      cwd: repoCwd,
      sessionId: 'fs-1',
      reason: 'user_manual',
    });
    await waitFor(
      () => received.some((m) => m.type === 'headless_control_result' && m.requestId === 'req-fs-1'),
      'req-fs-1 result',
    );
    const res1 = received.find(
      (m): m is Extract<IpcServerMessage, { type: 'headless_control_result' }> =>
        m.type === 'headless_control_result' && m.requestId === 'req-fs-1',
    );
    expect(res1).toMatchObject({
      type: 'headless_control_result',
      requestId: 'req-fs-1',
      action: 'force_settle',
      cwd: repoCwd,
      sessionId: 'fs-1',
      ok: true,
      summary: '已手动结束本地运行态并清空排队指令',
    });
    expect(daemon.getSnapshots().find((s) => s.sessionId === 'fs-1')?.liveState).toBe('idle');
    expect(daemon.getSnapshots().find((s) => s.sessionId === 'fs-1')?.isActive).toBe(false);
    expect(
      peekHeadlessSteeringSync(repoCwd, {
        sessionId: 'fs-1',
        fallbackToCwdWildcard: false,
        steeringDir,
      }),
    ).toBeUndefined();
    // fs-2 仍保持运行
    expect(daemon.getSnapshots().find((s) => s.sessionId === 'fs-2')?.liveState).toBe('thinking');

    // 2. Without sessionId -> settle all active/busy records in normalized cwd + clear targeted & wildcard steering
    client.send({
      type: 'session_force_settle',
      requestId: 'req-fs-cwd',
      cwd: repoCwd,
    });
    await waitFor(
      () => received.some((m) => m.type === 'headless_control_result' && m.requestId === 'req-fs-cwd'),
      'req-fs-cwd result',
    );
    const res2 = received.find(
      (m): m is Extract<IpcServerMessage, { type: 'headless_control_result' }> =>
        m.type === 'headless_control_result' && m.requestId === 'req-fs-cwd',
    );
    expect(res2?.action).toBe('force_settle');
    expect(res2?.ok).toBe(true);
    expect(res2?.summary).toBe('已手动结束本地运行态并清空排队指令');
    expect(daemon.getSnapshots().find((s) => s.sessionId === 'fs-2')?.liveState).toBe('idle');
    expect(daemon.getSnapshots().find((s) => s.sessionId === 'fs-2')?.isActive).toBe(false);
    expect(
      peekHeadlessSteeringSync(repoCwd, {
        sessionId: 'fs-2',
        fallbackToCwdWildcard: false,
        steeringDir,
      }),
    ).toBeUndefined();
    expect(peekHeadlessSteeringSync(repoCwd, { steeringDir })).toBeUndefined();

    // 3. Nothing running -> still clears steering and reports graceful summary
    enqueueHeadlessSteeringSync({
      cwd: repoCwd,
      sessionId: 'fs-1',
      mode: 'soft_inject',
      message: 'stale',
      nowMs: 3_000,
      steeringDir,
    });
    client.send({
      type: 'session_force_settle',
      requestId: 'req-fs-idle',
      cwd: repoCwd,
      sessionId: 'fs-1',
    });
    await waitFor(
      () => received.some((m) => m.type === 'headless_control_result' && m.requestId === 'req-fs-idle'),
      'req-fs-idle result',
    );
    const res3 = received.find(
      (m): m is Extract<IpcServerMessage, { type: 'headless_control_result' }> =>
        m.type === 'headless_control_result' && m.requestId === 'req-fs-idle',
    );
    expect(res3).toMatchObject({
      action: 'force_settle',
      ok: true,
      summary: '该任务当前未在运行，已清理排队指令',
    });
    expect(
      peekHeadlessSteeringSync(repoCwd, {
        sessionId: 'fs-1',
        fallbackToCwdWildcard: false,
        steeringDir,
      }),
    ).toBeUndefined();

    // 4. Missing cwd -> INVALID_REQUEST
    client.send({
      type: 'session_force_settle',
      requestId: 'req-fs-invalid',
      cwd: '   ',
    });
    await waitFor(
      () => received.some((m) => m.type === 'headless_control_result' && m.requestId === 'req-fs-invalid'),
      'req-fs-invalid result',
    );
    const res4 = received.find(
      (m): m is Extract<IpcServerMessage, { type: 'headless_control_result' }> =>
        m.type === 'headless_control_result' && m.requestId === 'req-fs-invalid',
    );
    expect(res4).toMatchObject({
      action: 'force_settle',
      ok: false,
      error: 'INVALID_REQUEST',
    });

    expect(settledKeys.length).toBeGreaterThanOrEqual(2);
    expect(trace.events.filter((e) => e.event === 'session_force_settled')).toHaveLength(2);
  });
});

describe('Multica 定期刷新防退化：不丢失父需求聚合、子单树与看板链接', () => {
  it('mergeExternalTaskContextPreservingHierarchy preserves parent/tree/url/ownership on degraded refresh while applying fresh status', () => {
    const previous: ExternalTaskContext = {
      provider: 'multica',
      providerLabel: 'Multica',
      workspaceId: WS_ID,
      workspaceSlug: 'traffic',
      taskShortId: 'abc123def',
      issueId: ISSUE_ID,
      identifier: 'TRA-2133',
      title: '子单：填单页打车券',
      status: 'in_progress',
      statusCategory: 'started',
      ownership: 'mine',
      ownerUserId: 'u-1',
      ownerName: '钱宇琛',
      issueUrl: `https://multica.sankuai.com/traffic/issues/${ISSUE_ID}`,
      rootIssueId: 'root-2125',
      rootIdentifier: 'TRA-2125',
      rootTitle: '研发：打车券新增点位',
      rootIssueUrl: 'https://multica.sankuai.com/traffic/issues/root-2125',
      issueTree: [
        { id: 'root-2125', identifier: 'TRA-2125', title: '研发：打车券新增点位', status: 'in_progress', depth: 0, ownership: 'mine' },
        { id: ISSUE_ID, identifier: 'TRA-2133', title: '子单：填单页打车券', status: 'in_progress', parentIssueId: 'root-2125', depth: 1, ownership: 'mine' },
        { id: 'child-2165', identifier: 'TRA-2165', title: '子单：订详页车站卡', status: 'in_review', parentIssueId: 'root-2125', depth: 1, ownership: 'mine' },
      ],
    };

    const degraded: ExternalTaskContext = {
      provider: 'multica',
      providerLabel: 'Multica',
      workspaceId: WS_ID,
      issueId: ISSUE_ID,
      identifier: 'TRA-2133',
      title: '子单：填单页打车券',
      status: 'done',
      statusCategory: 'completed',
      ownership: 'unknown',
      rootIssueId: ISSUE_ID,
      rootIdentifier: 'TRA-2133',
      rootTitle: '子单：填单页打车券',
    };

    const merged = mergeExternalTaskContextPreservingHierarchy(previous, degraded);
    expect(merged.rootIssueId).toBe('root-2125');
    expect(merged.rootIdentifier).toBe('TRA-2125');
    expect(merged.rootTitle).toBe('研发：打车券新增点位');
    expect(merged.rootIssueUrl).toBe('https://multica.sankuai.com/traffic/issues/root-2125');
    expect(merged.issueUrl).toBe(`https://multica.sankuai.com/traffic/issues/${ISSUE_ID}`);
    expect(merged.workspaceSlug).toBe('traffic');
    expect(merged.ownership).toBe('mine');
    expect(merged.ownerName).toBe('钱宇琛');
    expect(merged.status).toBe('done');
    expect(merged.statusCategory).toBe('completed');
    expect(merged.issueTree).toHaveLength(3);
    expect(merged.issueTree?.find((n) => n.id === ISSUE_ID)?.status).toBe('done');
    expect(merged.issueTree?.find((n) => n.id === ISSUE_ID)?.statusCategory).toBe('completed');
  });

  it('MulticaIssueResolver uses stale-while-error on transient parent/tree/workspace timeouts after 90s TTL', async () => {
    const dir = await makeTempDir();
    const configPath = path.join(dir, 'config.json');
    await writeFile(configPath, JSON.stringify({ app_url: 'https://multica.sankuai.com' }), 'utf8');

    const rootId = 'root-2125-uuid';
    const child2Id = 'child-2165-uuid';
    let nowMs = 2_000_000;
    let failParentAndTree = false;

    const resolver = new MulticaIssueResolver({
      configPath,
      now: () => nowMs,
      execCli: async (args) => {
        if (args[0] === 'workspace' && args[1] === 'list') {
          if (failParentAndTree) throw new Error('timed out');
          return JSON.stringify([{ id: WS_ID, slug: 'traffic' }]);
        }
        if (args[0] === 'issue' && args[1] === 'get' && args[2] === ISSUE_ID) {
          return JSON.stringify({
            id: ISSUE_ID,
            identifier: 'TRA-2133',
            title: '子单 A',
            status: failParentAndTree ? 'in_review' : 'in_progress',
            parent_issue_id: rootId,
          });
        }
        if (args[0] === 'issue' && args[1] === 'get' && args[2] === rootId) {
          if (failParentAndTree) throw new Error('timed out');
          return JSON.stringify({
            id: rootId,
            identifier: 'TRA-2125',
            title: '父需求',
            status: 'in_progress',
          });
        }
        if (args[0] === 'issue' && args[1] === 'tree' && args[2] === rootId) {
          if (failParentAndTree) throw new Error('timed out');
          return JSON.stringify({
            id: rootId,
            identifier: 'TRA-2125',
            title: '父需求',
            status: 'in_progress',
            children: [
              { id: ISSUE_ID, identifier: 'TRA-2133', title: '子单 A', status: 'in_progress', parent_issue_id: rootId },
              { id: child2Id, identifier: 'TRA-2165', title: '子单 B', status: 'in_review', parent_issue_id: rootId },
            ],
          });
        }
        throw new Error(`unexpected ${args.join(' ')}`);
      },
    });

    const first = await resolver.resolveTaskContext({ cwd: MULTICA_CWD, issueId: ISSUE_ID });
    expect(first?.rootIdentifier).toBe('TRA-2125');
    expect(first?.issueTree).toHaveLength(3);
    expect(first?.issueUrl).toBe(`https://multica.sankuai.com/traffic/issues/${ISSUE_ID}`);

    // 95s 后缓存过期，此时模拟 parent/tree/workspace CLI 偶发超时，必须复用 lastGood 不退化
    nowMs += 95_000;
    failParentAndTree = true;
    const second = await resolver.resolveTaskContext({ cwd: MULTICA_CWD, issueId: ISSUE_ID });
    expect(second?.rootIdentifier).toBe('TRA-2125');
    expect(second?.issueTree).toHaveLength(3);
    expect(second?.issueUrl).toBe(`https://multica.sankuai.com/traffic/issues/${ISSUE_ID}`);
    expect(second?.status).toBe('in_review');
  });

  it('LiveDaemon never collapses TRA-2125 workspace into standalone TRA-2133 when periodic refresh returns degraded context', async () => {
    const dir = await makeTempDir();
    const steeringDir = path.join(dir, 'steering');
    await mkdir(steeringDir, { recursive: true });
    let nowMs = 20_000;
    let returnDegraded = false;
    let resolveCount = 0;

    const fullContext: ExternalTaskContext = {
      provider: 'multica',
      providerLabel: 'Multica',
      workspaceId: WS_ID,
      workspaceSlug: 'traffic',
      taskShortId: 'abc123def',
      issueId: ISSUE_ID,
      identifier: 'TRA-2133',
      title: '子单 A',
      status: 'in_progress',
      statusCategory: 'started',
      ownership: 'mine',
      ownerName: '钱宇琛',
      issueUrl: `https://multica.sankuai.com/traffic/issues/${ISSUE_ID}`,
      rootIssueId: 'root-2125',
      rootIdentifier: 'TRA-2125',
      rootTitle: '父需求',
      rootIssueUrl: 'https://multica.sankuai.com/traffic/issues/root-2125',
      issueTree: [
        { id: 'root-2125', identifier: 'TRA-2125', title: '父需求', status: 'in_progress', depth: 0, ownership: 'mine' },
        { id: ISSUE_ID, identifier: 'TRA-2133', title: '子单 A', status: 'in_progress', parentIssueId: 'root-2125', depth: 1, ownership: 'mine' },
        { id: 'child-2165', identifier: 'TRA-2165', title: '子单 B', status: 'in_review', parentIssueId: 'root-2125', depth: 1, ownership: 'mine' },
      ],
    };

    const degradedContext: ExternalTaskContext = {
      provider: 'multica',
      providerLabel: 'Multica',
      workspaceId: WS_ID,
      taskShortId: 'abc123def',
      issueId: ISSUE_ID,
      identifier: 'TRA-2133',
      title: '子单 A',
      status: 'in_progress',
      ownership: 'unknown',
      rootIssueId: ISSUE_ID,
      rootIdentifier: 'TRA-2133',
    };

    const daemon = new LiveDaemon({
      ingestion: noopIngestion,
      ipc: new UnixSocketServer({ socketPath: path.join(dir, 'vigil.sock') }),
      diagnoser: noopDiagnoser,
      createEngine: () => new SessionEngine(),
      enableCodexAppServer: false,
      runtimeStateStore: null,
      homeDir: dir,
      steeringDir,
      externalTaskResolvers: [
        {
          provider: 'multica',
          providerLabel: 'Multica',
          canResolve: () => true,
          async resolveTaskContext() {
            resolveCount += 1;
            return returnDegraded ? degradedContext : fullContext;
          },
        },
      ],
      now: () => nowMs,
      stallTimeoutMs: 600_000,
      thinkingStallTimeoutMs: 600_000,
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());

    daemon.handleBeacon({
      kind: 'session_start',
      agentType: 'pi',
      sessionId: 'mc-deg-1',
      cwd: MULTICA_CWD,
      ts: nowMs,
    });
    daemon.handleBeacon({
      kind: 'user_prompt_submit',
      agentType: 'pi',
      sessionId: 'mc-deg-1',
      cwd: MULTICA_CWD,
      promptMessage: 'run task',
      ts: nowMs,
    });
    await waitFor(() => resolveCount === 1, 'initial full resolve');
    expect(daemon.getWorkspaces().find((w) => w.id === 'multica:TRA-2125')).toBeDefined();

    // 95s 后触发定期刷新，模拟解析器返回降级单节点 TRA-2133
    nowMs += 95_000;
    returnDegraded = true;
    (daemon as unknown as { checkStalled(): void }).checkStalled();
    await waitFor(() => resolveCount === 2, 'periodic degraded refresh');
    await new Promise((resolve) => setTimeout(resolve, 20));

    const ws = daemon.getWorkspaces().find((w) => w.id === 'multica:TRA-2125');
    expect(ws).toBeDefined();
    expect(ws?.projectName).toBe('TRA-2125');
    expect(ws?.externalTaskRequirement?.rootIdentifier).toBe('TRA-2125');
    expect(ws?.externalTaskRequirement?.issueTree).toHaveLength(3);
    expect(ws?.externalTaskRequirement?.issueUrl).toBe(fullContext.issueUrl);
  });
});
