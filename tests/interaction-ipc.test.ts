import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import type { Socket } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { AntigravityLiveTailer } from '../src/adapters/antigravity/live-tailer.js';
import { UnixSocketClient } from '../src/adapters/ipc/unix-socket-client.js';
import { UnixSocketServer } from '../src/adapters/ipc/unix-socket-server.js';
import { InteractionBroker } from '../src/app/daemon/interaction-broker.js';
import { IDLE_INACTIVE_AFTER_MS } from '../src/app/daemon/session-helpers.js';
import { LiveDaemon } from '../src/app/live-daemon.js';
import { SessionEngine } from '../src/domain/index.js';
import type {
  InteractionRequest,
  InteractionResponse,
  IpcServerMessage,
  L2DiagnosisRequest,
  LiveFactsBatch,
  LiveIngestionPort,
  SemanticAnnotation,
  SemanticDiagnoserPort,
} from '../src/ports/index.js';

/**
 * 双向交互总线端到端测试（真实临时 Unix Socket + 真实 LiveDaemon）。
 *
 * 覆盖三个真实的进程级风险：
 *  1. 没有灵动岛订阅者时，hook 必须 **零延迟** 回退原生弹窗（绝不干等超时）；
 *  2. UI 回执必须单播回发起请求的 socket，answers 完整无损；
 *  3. 任何一条死路（超时 / hook 断连 / Daemon 停机）都必须广播 `interaction_resolved`，
 *     否则灵动岛上会挂着永远没人能回答的幽灵确认卡。
 */

const TS = 1_735_000_000_000;
const CLEANUP: Array<() => Promise<void> | void> = [];
const TEMP_DIRS: string[] = [];

afterEach(async () => {
  for (const fn of CLEANUP.splice(0).reverse()) {
    try {
      await fn();
    } catch {
      /* 清理失败不掩盖真实断言结果 */
    }
  }
  for (const dir of TEMP_DIRS.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

// ============================================================================
// 脚手架
// ============================================================================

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
  const dir = await mkdtemp(path.join(os.tmpdir(), 'agentpulse-ia-'));
  TEMP_DIRS.push(dir);
  return path.join(dir, 'pulse.sock');
}

class NoopIngestion implements LiveIngestionPort {
  started = false;

  async start(onBatch: (batch: LiveFactsBatch) => void): Promise<void> {
    void onBatch;
    this.started = true;
  }

  async stop(): Promise<void> {
    this.started = false;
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
      oneLineSummary: '本地 stub 未接入模型',
      createdAt: Date.now(),
    };
  }
}

interface Bus {
  readonly socketPath: string;
  readonly daemon: LiveDaemon;
  readonly server: UnixSocketServer;
}

async function startBus(ingestion: LiveIngestionPort = new NoopIngestion()): Promise<Bus> {
  const socketPath = await tempSocketPath();
  const server = new UnixSocketServer({ socketPath });
  const daemon = new LiveDaemon({
    ingestion,
    ipc: server,
    diagnoser: new NoopDiagnoser(),
    createEngine: () => new SessionEngine(),
    onLog: () => {
      /* 测试不关心日志 */
    },
  });
  await daemon.start();
  CLEANUP.push(async () => {
    await daemon.stop();
  });
  return { socketPath, daemon, server };
}

/** 灵动岛侧（订阅 + 收广播 + 发回执）。 */
interface UiProbe {
  readonly client: UnixSocketClient;
  readonly messages: IpcServerMessage[];
  send(payload: unknown): void;
}

async function connectUi(socketPath: string): Promise<UiProbe> {
  const client = new UnixSocketClient({ socketPath, autoSubscribe: true, reconnect: false });
  const messages: IpcServerMessage[] = [];
  client.onMessage((message) => messages.push(message));
  CLEANUP.push(() => client.close());
  await client.connect();
  // 收到 snapshot 说明服务端已经把它登记为订阅者（hasSubscribers 才会是 true）。
  await waitFor(() => messages.find((message) => message.type === 'snapshot'), 'UI 收到 snapshot');
  return {
    client,
    messages,
    send: (payload: unknown) => {
      client.send(payload as never);
    },
  };
}

/** hook / 扩展侧（短连接发完等回执，不订阅）。 */
class RawHook {
  readonly messages: IpcServerMessage[] = [];
  private readonly socket: Socket;
  private buffer = '';

  private constructor(socket: Socket) {
    this.socket = socket;
    socket.on('data', (chunk: Buffer) => this.consume(chunk));
    socket.on('error', () => {
      /* 关闭期的 EPIPE 不该让测试炸掉 */
    });
  }

  static async connect(socketPath: string): Promise<RawHook> {
    const socket = createConnection(socketPath);
    const hook = new RawHook(socket);
    CLEANUP.push(() => hook.close());
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', () => resolve());
      socket.once('error', (error: Error) => reject(error));
    });
    return hook;
  }

  send(payload: unknown): void {
    this.socket.write(`${JSON.stringify(payload)}\n`);
  }

  close(): void {
    if (!this.socket.destroyed) this.socket.destroy();
  }

  results(): readonly Extract<IpcServerMessage, { type: 'interaction_result' }>[] {
    return this.messages.filter(
      (message): message is Extract<IpcServerMessage, { type: 'interaction_result' }> =>
        message.type === 'interaction_result',
    );
  }

  private consume(chunk: Buffer): void {
    this.buffer += chunk.toString('utf8');
    for (;;) {
      const index = this.buffer.indexOf('\n');
      if (index < 0) return;
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (line.length === 0) continue;
      try {
        const parsed = JSON.parse(line) as IpcServerMessage;
        if (typeof parsed === 'object' && parsed !== null) this.messages.push(parsed);
      } catch {
        /* 坏行丢弃 */
      }
    }
  }
}

function permissionRequest(overrides: Partial<InteractionRequest> = {}): InteractionRequest {
  return {
    requestId: 'req-perm-1',
    kind: 'permission',
    agentType: 'pi',
    sessionId: 'sess-1',
    cwd: '/Users/dev/proj',
    projectName: 'proj',
    toolName: 'run_command',
    command: 'rm -rf dist && npm run build',
    reason: '需要执行会改动磁盘的命令',
    createdAt: TS,
    expiresAt: TS + 120_000,
    ...overrides,
  };
}

function questionRequest(overrides: Partial<InteractionRequest> = {}): InteractionRequest {
  return {
    requestId: 'req-q-1',
    kind: 'question',
    agentType: 'antigravity',
    sessionId: 'sess-q',
    cwd: '/Users/dev/proj',
    projectName: 'proj',
    toolName: 'ask_question',
    createdAt: TS,
    expiresAt: TS + 120_000,
    questions: [
      { question: '要不要顺带升级依赖？', options: ['升级', '保持现状'], isMultiSelect: false },
      { question: '先验证哪几项？', options: ['typecheck', 'vitest', 'e2e'], isMultiSelect: true },
    ],
    ...overrides,
  };
}

// ============================================================================
// 1) 无 UI 订阅者：立刻回退原生弹窗
// ============================================================================

describe('交互总线 · 无 UI 订阅者', () => {
  it('interaction_request 零延迟返回 fallback_native（不干等 120s 超时）', async () => {
    const bus = await startBus();
    const hook = await RawHook.connect(bus.socketPath);

    const started = Date.now();
    hook.send({ type: 'interaction_request', request: permissionRequest() });
    const result = await waitFor(() => hook.results()[0], 'hook 收到 interaction_result', 2000);
    const elapsed = Date.now() - started;

    expect(result.response.action).toBe('fallback_native');
    expect(result.response.reason).toBe('no_ui_subscribers');
    // 立刻返回：绝不能等到 expiresAt（120s）或默认超时。
    expect(elapsed).toBeLessThan(1000);
    expect(bus.daemon.getPendingInteractions()).toHaveLength(0);
  });
});

// ============================================================================
// 2) 权限确认：UI 回执单播回 hook
// ============================================================================

describe('交互总线 · 权限确认往返', () => {
  it('UI 收到 interaction_prompt，回 allow 后 hook 收到 interaction_result(allow)', async () => {
    const bus = await startBus();
    const ui = await connectUi(bus.socketPath);
    const hook = await RawHook.connect(bus.socketPath);

    hook.send({ type: 'interaction_request', request: permissionRequest() });

    const prompt = await waitFor(
      () => ui.messages.find((message) => message.type === 'interaction_prompt'),
      'UI 收到 interaction_prompt',
    );
    expect(prompt.type).toBe('interaction_prompt');
    if (prompt.type === 'interaction_prompt') {
      expect(prompt.request.requestId).toBe('req-perm-1');
      expect(prompt.request.command).toContain('npm run build');
    }
    // 挂起期间 snapshot 视图里能看到它
    expect(bus.daemon.getPendingInteractions().map((request) => request.requestId)).toEqual([
      'req-perm-1',
    ]);

    ui.send({
      type: 'interaction_response',
      response: { requestId: 'req-perm-1', action: 'allow' },
    });

    const result = await waitFor(() => hook.results()[0], 'hook 收到 interaction_result');
    expect(result.response.requestId).toBe('req-perm-1');
    expect(result.response.action).toBe('allow');

    const resolved = await waitFor(
      () => ui.messages.find((message) => message.type === 'interaction_resolved'),
      'UI 收到 interaction_resolved',
    );
    expect(resolved.type === 'interaction_resolved' ? resolved.requestId : '').toBe('req-perm-1');
    expect(resolved.type === 'interaction_resolved' ? resolved.action : '').toBe('allow');

    const ack = await waitFor(
      () => ui.messages.find((message) => message.type === 'ack'),
      'UI 收到 ack',
    );
    expect(ack.type === 'ack' ? ack.ok : false).toBe(true);
    expect(ack.type === 'ack' ? ack.requestType : '').toBe('interaction_response');
    expect(bus.daemon.getPendingInteractions()).toHaveLength(0);
  });
});

// ============================================================================
// 3) 提问（多题 / 多选）：answers 完整无损
// ============================================================================

describe('交互总线 · 提问往返', () => {
  it('多题单选 + 多选的 answers 逐字段透传给 hook', async () => {
    const bus = await startBus();
    const ui = await connectUi(bus.socketPath);
    const hook = await RawHook.connect(bus.socketPath);

    hook.send({ type: 'interaction_request', request: questionRequest() });
    const prompt = await waitFor(
      () => ui.messages.find((message) => message.type === 'interaction_prompt'),
      'UI 收到 interaction_prompt',
    );
    expect(prompt.type === 'interaction_prompt' ? prompt.request.kind : '').toBe('question');
    expect(prompt.type === 'interaction_prompt' ? prompt.request.questions : []).toHaveLength(2);

    const answers = [
      { questionIndex: 0, selectedOptions: ['保持现状'], customText: '先不升级' },
      { questionIndex: 1, selectedOptions: ['typecheck', 'vitest'], skipped: false },
    ];
    const response: InteractionResponse = {
      requestId: 'req-q-1',
      action: 'answer',
      answers,
    };
    ui.send({ type: 'interaction_response', response });

    const result = await waitFor(() => hook.results()[0], 'hook 收到 interaction_result');
    expect(result.response.action).toBe('answer');
    expect(result.response.answers).toEqual(answers);
  });
});

// ============================================================================
// 4) 超时：自动 fallback_native + 广播 interaction_resolved
// ============================================================================

describe('交互总线 · 超时', () => {
  it('expiresAt 到期自动回退原生弹窗并清理 UI 上的确认卡', async () => {
    const bus = await startBus();
    const ui = await connectUi(bus.socketPath);
    const hook = await RawHook.connect(bus.socketPath);

    // 服务端把 TTL 夹到 [1s, 300s]，这里给它 1.2s。
    const expiresAt = Date.now() + 1_200;
    hook.send({
      type: 'interaction_request',
      request: permissionRequest({ requestId: 'req-timeout', createdAt: Date.now(), expiresAt }),
    });

    await waitFor(
      () => ui.messages.find((message) => message.type === 'interaction_prompt'),
      'UI 收到 interaction_prompt',
    );

    const result = await waitFor(() => hook.results()[0], 'hook 收到超时回退', 5000);
    expect(result.response.requestId).toBe('req-timeout');
    expect(result.response.action).toBe('fallback_native');
    expect(result.response.reason).toBe('timeout');

    const resolved = await waitFor(
      () => ui.messages.find((message) => message.type === 'interaction_resolved'),
      'UI 收到 interaction_resolved',
    );
    expect(resolved.type === 'interaction_resolved' ? resolved.action : '').toBe(
      'fallback_native',
    );
    expect(bus.daemon.getPendingInteractions()).toHaveLength(0);
  });

  it('expiresAt 为 0 或缺省时不超时、始终留在 getPendingInteractions() 中，并可通过响应或断连正常收口', async () => {
    const bus = await startBus();
    const ui = await connectUi(bus.socketPath);
    const hookZero = await RawHook.connect(bus.socketPath);
    const hookOmitted = await RawHook.connect(bus.socketPath);

    // 1) 显式传 expiresAt: 0：留在挂起队列中，直到 UI 主动响应
    hookZero.send({
      type: 'interaction_request',
      request: permissionRequest({ requestId: 'req-no-timeout-zero', expiresAt: 0 }),
    });

    // 2) 缺省 expiresAt（未传字段）：UnixSocketServer 归一化为 0，同样留在挂起队列中（使用独立 sessionId 避免触发重放去重）
    const omittedRaw = {
      ...permissionRequest({ requestId: 'req-no-timeout-omitted', sessionId: 'sess-2' }),
    } as Record<string, unknown>;
    delete omittedRaw.expiresAt;
    hookOmitted.send({ type: 'interaction_request', request: omittedRaw });

    const promptZero = await waitFor(
      () =>
        ui.messages.find(
          (m): m is Extract<IpcServerMessage, { type: 'interaction_prompt' }> =>
            m.type === 'interaction_prompt' && m.request.requestId === 'req-no-timeout-zero',
        ),
      'UI 收到 req-no-timeout-zero',
    );
    const promptOmitted = await waitFor(
      () =>
        ui.messages.find(
          (m): m is Extract<IpcServerMessage, { type: 'interaction_prompt' }> =>
            m.type === 'interaction_prompt' && m.request.requestId === 'req-no-timeout-omitted',
        ),
      'UI 收到 req-no-timeout-omitted',
    );
    expect(promptZero.request.expiresAt).toBe(0);
    expect(promptOmitted.request.expiresAt).toBe(0);

    // 即使时间推进很久也不应从挂起队列过期（验证 InteractionBroker 内部 deadlineAt = Infinity）
    let clockMs = TS;
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const brokerCallsBefore = setTimeoutSpy.mock.calls.length;
    const broker = new InteractionBroker({
      now: () => clockMs,
      findSession: () => undefined,
      getSessionByKey: () => undefined,
      onSessionUpdated: () => undefined,
      broadcast: () => undefined,
      log: () => undefined,
    });
    const pendingPromise = broker.enqueue(
      permissionRequest({ requestId: 'req-broker-forever', expiresAt: 0 }),
    );
    expect(setTimeoutSpy.mock.calls.length).toBe(brokerCallsBefore);
    setTimeoutSpy.mockRestore();

    clockMs += 7 * 24 * 60 * 60 * 1000;
    expect(broker.getPendingInteractions().map((r) => r.requestId)).toEqual(['req-broker-forever']);
    broker.handleResponse({ requestId: 'req-broker-forever', action: 'allow' });
    await expect(pendingPromise).resolves.toMatchObject({
      requestId: 'req-broker-forever',
      action: 'allow',
    });
    expect(broker.getPendingInteractions()).toHaveLength(0);

    // 3) 真实总线上的两条无超时请求仍在等待中，分别通过 UI 响应与断连收口
    expect(bus.daemon.getPendingInteractions().map((r) => r.requestId).sort()).toEqual([
      'req-no-timeout-omitted',
      'req-no-timeout-zero',
    ]);

    ui.send({
      type: 'interaction_response',
      response: { requestId: 'req-no-timeout-zero', action: 'allow' },
    });
    const zeroResult = await waitFor(() => hookZero.results()[0], 'hookZero 收到 allow');
    expect(zeroResult.response.action).toBe('allow');

    hookOmitted.close();
    const omittedResolved = await waitFor(
      () =>
        ui.messages.find(
          (m) => m.type === 'interaction_resolved' && m.requestId === 'req-no-timeout-omitted',
        ),
      'UI 收到 req-no-timeout-omitted 的 interaction_resolved',
    );
    expect(
      omittedResolved.type === 'interaction_resolved' ? omittedResolved.action : '',
    ).toBe('fallback_native');
    await waitFor(() => bus.daemon.getPendingInteractions().length === 0, '无超时挂起队列清空');
  });
});

// ============================================================================
// 5) hook 中途断连：清理 UI 幽灵卡
// ============================================================================

describe('交互总线 · hook 断连', () => {
  it('请求 socket 中途断开时广播 interaction_resolved 并清空挂起队列', async () => {
    const bus = await startBus();
    const ui = await connectUi(bus.socketPath);
    const hook = await RawHook.connect(bus.socketPath);

    hook.send({ type: 'interaction_request', request: permissionRequest({ requestId: 'req-drop' }) });
    await waitFor(
      () => ui.messages.find((message) => message.type === 'interaction_prompt'),
      'UI 收到 interaction_prompt',
    );
    expect(bus.daemon.getPendingInteractions()).toHaveLength(1);

    hook.close();

    const resolved = await waitFor(
      () => ui.messages.find((message) => message.type === 'interaction_resolved'),
      'UI 收到 interaction_resolved',
    );
    expect(resolved.type === 'interaction_resolved' ? resolved.requestId : '').toBe('req-drop');
    expect(resolved.type === 'interaction_resolved' ? resolved.action : '').toBe(
      'fallback_native',
    );
    await waitFor(
      () => bus.daemon.getPendingInteractions().length === 0,
      '挂起队列被清空',
    );
  });
});

// ============================================================================
// 6) Daemon 停机：释放所有挂起请求
// ============================================================================

describe('交互总线 · Daemon 停机', () => {
  it('stop() 把所有挂起交互 resolve 为 fallback_native，不留悬置 Promise', async () => {
    const bus = await startBus();
    const ui = await connectUi(bus.socketPath);
    const hook = await RawHook.connect(bus.socketPath);

    hook.send({ type: 'interaction_request', request: permissionRequest({ requestId: 'req-stop' }) });
    await waitFor(
      () => ui.messages.find((message) => message.type === 'interaction_prompt'),
      'UI 收到 interaction_prompt',
    );

    await bus.daemon.stop();

    const result = await waitFor(() => hook.results()[0], 'hook 收到停机回退', 2000);
    expect(result.response.requestId).toBe('req-stop');
    expect(result.response.action).toBe('fallback_native');
    expect(bus.daemon.getPendingInteractions()).toHaveLength(0);
  });
});

// ============================================================================
// 7) snapshot 携带挂起中的 pendingInteractions
// ============================================================================

describe('交互总线 · snapshot', () => {
  it('后连上来的 UI 能从 snapshot 重建未处理的确认卡', async () => {
    const bus = await startBus();
    const firstUi = await connectUi(bus.socketPath);
    const hook = await RawHook.connect(bus.socketPath);

    hook.send({ type: 'interaction_request', request: permissionRequest({ requestId: 'req-snap' }) });
    await waitFor(
      () => firstUi.messages.find((message) => message.type === 'interaction_prompt'),
      'UI 收到 interaction_prompt',
    );

    const lateUi = await connectUi(bus.socketPath);
    const snapshot = await waitFor(
      () => lateUi.messages.find((message) => message.type === 'snapshot'),
      '新 UI 收到 snapshot',
    );
    expect(snapshot.type).toBe('snapshot');
    if (snapshot.type === 'snapshot') {
      expect(snapshot.pendingInteractions?.map((request) => request.requestId)).toEqual([
        'req-snap',
      ]);
      expect(snapshot.pendingInteractions?.[0]?.command).toContain('npm run build');
    }

    // 让挂起项收口，避免 afterEach 里的 stop 与断言互相干扰
    firstUi.send({
      type: 'interaction_response',
      response: { requestId: 'req-snap', action: 'deny' },
    });
    await waitFor(() => bus.daemon.getPendingInteractions().length === 0, '挂起队列被清空');
  });
});

// ============================================================================
// 8) AGY ask_question 在途：状态是 waiting_user，不是「调用工具中」
// ============================================================================

interface TempAgy {
  readonly root: string;
  readonly dbPath: string;
  readonly transcriptPath: string;
}

async function makeTempAgy(conversationId: string, cwd: string): Promise<TempAgy> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agentpulse-agy-'));
  TEMP_DIRS.push(root);
  const brainDir = path.join(root, 'brain', conversationId, '.system_generated', 'logs');
  await mkdir(brainDir, { recursive: true });
  return {
    root,
    dbPath: path.join(root, 'conversation_summaries.db'),
    transcriptPath: path.join(brainDir, 'transcript.jsonl'),
  };
}

function agyTimestamp(date: Date): string {
  return date.toISOString().replace('T', ' ').replace('Z', '+00:00');
}

function seedRunningConversation(dbPath: string, conversationId: string, cwd: string): void {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id text PRIMARY KEY,
      title text,
      status text,
      not_fully_idle numeric,
      last_modified_time datetime,
      workspace_uris text,
      parent_conversation_id text,
      killed numeric
    );
  `);
  db.prepare(
    `INSERT INTO conversation_summaries
     (conversation_id, title, status, not_fully_idle, last_modified_time, workspace_uris, parent_conversation_id, killed)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    conversationId,
    '交互总线会话',
    'CASCADE_RUN_STATUS_RUNNING',
    1,
    agyTimestamp(new Date()),
    JSON.stringify([`file://${cwd}`]),
    '',
    0,
  );
  db.close();
}

/** AGY 的 args 每个值都被再 JSON 字符串化一次。 */
function agyArgs(entries: readonly (readonly [string, unknown])[]): Record<string, string> {
  const args: Record<string, string> = {};
  for (const [key, value] of entries) {
    args[key] = JSON.stringify(value);
  }
  return args;
}

describe('AGY 提问状态精度', () => {
  it('ask_question 在途时 liveState 为 waiting_user，当前步骤是「等待你回答问题」', async () => {
    const conversationId = 'conv-ask';
    const cwd = '/Users/dev/ask-proj';
    const temp = await makeTempAgy(conversationId, cwd);
    seedRunningConversation(temp.dbPath, conversationId, cwd);
    await writeFile(
      temp.transcriptPath,
      `${[
        {
          step_index: 0,
          source: 'USER_EXPLICIT',
          type: 'USER_INPUT',
          status: 'DONE',
          created_at: new Date(TS).toISOString(),
          content: '把依赖升级一下',
        },
        {
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          created_at: new Date(TS + 1_000).toISOString(),
          content: '',
          tool_calls: [
            {
              name: 'ask_question',
              args: agyArgs([['Question', '要不要顺带升级 react 依赖？']]),
            },
          ],
        },
      ]
        .map((row) => JSON.stringify(row))
        .join('\n')}\n`,
    );

    const tailer = new AntigravityLiveTailer({
      antigravityRoot: temp.root,
      dbPath: temp.dbPath,
      // 只靠首次 start() 的 tick，避免定时器带来时序抖动
      pollIntervalMs: 60_000,
    });
    const bus = await startBus(tailer);

    const snapshot = await waitFor(
      () => bus.daemon.getSnapshots().find((item) => item.sessionId === conversationId),
      'AGY 会话出现在快照里',
    );
    expect(snapshot.liveState).toBe('waiting_user');
    // 待收尾的 ask_question 不再是「正在执行的工具」
    expect(snapshot.activeTool?.toolName).toBe('ask_question');

    const workspaces = bus.daemon.getWorkspaces();
    const wave = workspaces
      .flatMap((workspace) => workspace.waves)
      .find((item) => item.primarySessionId === conversationId);
    expect(wave).toBeDefined();
    expect(wave?.currentStepLabel).toBe('等待你回答问题');
    expect(wave?.activeAlertBanner).toBe('等待你确认操作');
  });
});

// ============================================================================
// 9) snapshot 空数组、waiting_user 自愈、Subagent 隔离、always_allow 与精准孤儿消解
// ============================================================================

describe('交互总线与 Daemon 稳定性加固', () => {
  it('snapshot 在无挂起交互时仍显式下发 pendingInteractions: []', async () => {
    const bus = await startBus();
    const ui = await connectUi(bus.socketPath);

    const initialSnapshot = ui.messages.find((message) => message.type === 'snapshot');
    expect(initialSnapshot?.type).toBe('snapshot');
    if (initialSnapshot?.type === 'snapshot') {
      expect(Array.isArray(initialSnapshot.pendingInteractions)).toBe(true);
      expect(initialSnapshot.pendingInteractions).toEqual([]);
    }
  });

  it('会记住会话级 always_allow 并在 session_end 时回收；不同命令或会话不越界', async () => {
    const bus = await startBus();
    const ui = await connectUi(bus.socketPath);
    const hook = await RawHook.connect(bus.socketPath);

    // 1) 首次请求 cp dist/a.js dist/b.js -> UI 选择 always_allow
    hook.send({
      type: 'interaction_request',
      request: permissionRequest({
        requestId: 'req-aa-1',
        sessionId: 'sess-aa',
        toolName: 'Bash',
        command: 'cp   dist/a.js dist/b.js',
      }),
    });
    await waitFor(
      () =>
        ui.messages.find(
          (m) => m.type === 'interaction_prompt' && m.request.requestId === 'req-aa-1',
        ),
      '首次权限卡弹出',
    );
    ui.send({
      type: 'interaction_response',
      response: { requestId: 'req-aa-1', action: 'always_allow' },
    });
    const firstResult = await waitFor(() => hook.results()[0], '首次结果回传');
    expect(firstResult.response.action).toBe('always_allow');

    // 2) 同会话再发相同工具+规范化命令 -> 不弹窗、不置 waiting_user，秒回 allow
    const promptCountBefore = ui.messages.filter((m) => m.type === 'interaction_prompt').length;
    hook.send({
      type: 'interaction_request',
      request: permissionRequest({
        requestId: 'req-aa-2',
        sessionId: 'sess-aa',
        toolName: 'Bash',
        command: 'cp dist/a.js dist/b.js',
      }),
    });
    const secondResult = await waitFor(
      () => hook.results().find((r) => r.response.requestId === 'req-aa-2'),
      '命中 always_allow 自动放行',
    );
    expect(secondResult.response.action).toBe('allow');
    expect(secondResult.response.reason).toContain('始终允许');
    expect(ui.messages.filter((m) => m.type === 'interaction_prompt')).toHaveLength(
      promptCountBefore,
    );
    expect(bus.daemon.getPendingInteractions()).toHaveLength(0);

    // 3) 不同命令仍需弹窗确认
    hook.send({
      type: 'interaction_request',
      request: permissionRequest({
        requestId: 'req-aa-3',
        sessionId: 'sess-aa',
        toolName: 'Bash',
        command: 'sudo reboot',
      }),
    });
    await waitFor(
      () =>
        ui.messages.find(
          (m) => m.type === 'interaction_prompt' && m.request.requestId === 'req-aa-3',
        ),
      '不同命令仍弹窗',
    );
    ui.send({
      type: 'interaction_response',
      response: { requestId: 'req-aa-3', action: 'deny' },
    });
    await waitFor(() => bus.daemon.getPendingInteractions().length === 0, 'req-aa-3 收口');

    // 4) session_end 后记忆回收，同命令再次请求会重新弹窗
    bus.daemon.handleBeacon({
      kind: 'session_end',
      agentType: 'claude-code',
      sessionId: 'sess-aa',
      cwd: '/Users/dev/proj',
      ts: Date.now(),
    });
    hook.send({
      type: 'interaction_request',
      request: permissionRequest({
        requestId: 'req-aa-4',
        sessionId: 'sess-aa',
        toolName: 'Bash',
        command: 'cp dist/a.js dist/b.js',
      }),
    });
    await waitFor(
      () =>
        ui.messages.find(
          (m) => m.type === 'interaction_prompt' && m.request.requestId === 'req-aa-4',
        ),
      'session_end 后重新弹窗',
    );
    ui.send({
      type: 'interaction_response',
      response: { requestId: 'req-aa-4', action: 'deny' },
    });
    await waitFor(() => bus.daemon.getPendingInteractions().length === 0, 'req-aa-4 收口');
  });

  it('resolveOrphanForActivity 校验 toolName 防误杀并发工具审批，并清理无 toolUseId 的过期 question', async () => {
    const broadcasts: IpcServerMessage[] = [];
    let now = TS;
    const broker = new InteractionBroker({
      findSession: () => undefined,
      getSessionByKey: () => undefined,
      onSessionUpdated: () => undefined,
      broadcast: (msg) => broadcasts.push(msg),
      now: () => now,
      log: () => undefined,
    });

    const bashPerm = broker.enqueue(
      permissionRequest({
        requestId: 'req-orphan-bash',
        sessionId: 'sess-conc',
        toolName: 'Bash',
        toolUseId: undefined,
      }),
    );
    const questionNoToolUseId = broker.enqueue(
      questionRequest({
        requestId: 'req-orphan-q',
        sessionId: 'sess-conc',
        toolName: 'ask_question',
        toolUseId: undefined,
      }),
    );

    // 并发的 Read tool_end（无 toolUseId）不得误杀 Bash 审批或 question
    expect(
      broker.resolveOrphanForActivity({
        sessionId: 'sess-conc',
        toolName: 'Read',
        eventKind: 'tool_end',
      }),
    ).toBe(0);
    expect(broker.getPendingInteractions()).toHaveLength(2);

    // 匹配的 Bash tool_end（无 toolUseId）仅收口 Bash 审批，保留 question
    expect(
      broker.resolveOrphanForActivity({
        sessionId: 'sess-conc',
        toolName: 'Bash',
        eventKind: 'tool_end',
      }),
    ).toBe(1);
    expect((await bashPerm).reason).toBe('resolved_in_terminal');
    expect(broker.getPendingInteractions().map((r) => r.requestId)).toEqual(['req-orphan-q']);

    // user_prompt_submit / agent_settled / session_end 清理未关联 toolUseId 的 question
    expect(
      broker.resolveOrphanForActivity({
        sessionId: 'sess-conc',
        eventKind: 'agent_settled',
      }),
    ).toBe(1);
    expect((await questionNoToolUseId).reason).toBe('resolved_in_terminal');
    expect(broker.getPendingInteractions()).toHaveLength(0);
    now += 1000;
  });

  it('Subagent beacon 不覆写父会话 activeTool/waitingPrompt，只刷新父会话 lastActivityAt', () => {
    let now = TS;
    const daemon = new LiveDaemon({
      ingestion: new NoopIngestion(),
      ipc: new UnixSocketServer({ socketPath: path.join(os.tmpdir(), 'unused-subagent.sock') }),
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      now: () => now,
    });

    // 1) 父会话正在 waiting_user 并持有自己的 activeTool
    daemon.handleBeacon({
      kind: 'tool_start',
      agentType: 'claude-code',
      sessionId: 'parent-1',
      sessionPath: '/tmp/parent-1.jsonl',
      cwd: '/Users/dev/proj',
      toolName: 'Agent',
      toolCallId: 'call-parent',
      ts: TS,
    });
    daemon.handleBeacon({
      kind: 'ui_prompt_start',
      agentType: 'claude-code',
      sessionId: 'parent-1',
      sessionPath: '/tmp/parent-1.jsonl',
      cwd: '/Users/dev/proj',
      promptMessage: '请确认主任务操作',
      ts: TS + 500,
    });

    // 2) 子代理 beacon 到达（携带非空 agentId 且不同于 sessionId）
    now = TS + 10_000;
    daemon.handleBeacon({
      kind: 'tool_start',
      agentType: 'claude-code',
      sessionId: 'parent-1',
      sessionPath: '/tmp/parent-1-sub.jsonl',
      agentId: 'subagent-xyz',
      subagentType: 'Explore',
      cwd: '/Users/dev/proj',
      toolName: 'Read',
      toolCallId: 'call-sub-1',
      ts: now,
    });
    daemon.handleBeacon({
      kind: 'agent_settled',
      agentType: 'claude-code',
      sessionId: 'parent-1',
      agentId: 'subagent-xyz',
      cwd: '/Users/dev/proj',
      ts: now + 500,
    });

    const snap = daemon.getSnapshots().find((s) => s.sessionId === 'parent-1');
    expect(snap).toBeDefined();
    expect(snap?.liveState).toBe('waiting_user');
    expect(snap?.waitingPrompt).toBe('请确认主任务操作');
    expect(snap?.activeTool?.toolName).toBe('Agent');
    expect(snap?.sourcePath).toBe('/tmp/parent-1.jsonl');
    expect(snap?.lastActivityAt).toBe(now + 500);
  });

  it('waiting_user 僵尸态自愈（尊重挂起交互卡）与超长 stalled 退居非活跃', async () => {
    let now = TS;
    const socketPath = await tempSocketPath();
    const server = new UnixSocketServer({ socketPath });
    const daemon = new LiveDaemon({
      ingestion: new NoopIngestion(),
      ipc: server,
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      stallTimeoutMs: 5_000,
      now: () => now,
    });
    await daemon.start();
    CLEANUP.push(() => daemon.stop());

    const ui = await connectUi(socketPath);

    // 1) 有挂起交互请求的 waiting_user：即使 JSONL 已收口或超过 3 分钟，绝不误收口
    daemon.handleBatch({
      sessionId: 'sess-with-card',
      agentType: 'pi',
      cwd: '/Users/dev/proj',
      events: [
        { kind: 'session_meta', id: 'm1', parentId: null, ts: now, sessionId: 'sess-with-card', cwd: '/Users/dev/proj', agentType: 'pi' },
        { kind: 'user_prompt', id: 'u1', parentId: 'm1', ts: now + 10, text: '执行命令' },
        { kind: 'assistant_note', id: 'a1', parentId: 'u1', ts: now + 20, text: 'done', hasThinking: false, stopReason: 'stop' },
      ],
    });
    const pendingReqPromise = daemon.handleInteractionRequest(
      permissionRequest({
        requestId: 'req-hold-1',
        sessionId: 'sess-with-card',
        createdAt: now,
        expiresAt: now + 600_000,
      }),
      { hasSubscribers: true },
    );
    await waitFor(() => ui.messages.find((m) => m.type === 'interaction_prompt'), '等待交互卡下发');

    now = TS + 200_000;
    daemon.checkStalled();
    expect(daemon.getSnapshots().find((s) => s.sessionId === 'sess-with-card')?.liveState).toBe(
      'waiting_user',
    );
    daemon.handleInteractionResponse({ requestId: 'req-hold-1', action: 'deny' });
    await pendingReqPromise;

    // 2) 无挂起交互且确定性投影已收口：超过 10s 宽限即自动收口为 idle
    daemon.handleBatch({
      sessionId: 'sess-settled-wait',
      agentType: 'pi',
      cwd: '/Users/dev/proj',
      events: [
        { kind: 'session_meta', id: 'm2', parentId: null, ts: now, sessionId: 'sess-settled-wait', cwd: '/Users/dev/proj', agentType: 'pi' },
        { kind: 'user_prompt', id: 'u2', parentId: 'm2', ts: now + 10, text: 'hi' },
        { kind: 'assistant_note', id: 'a2', parentId: 'u2', ts: now + 20, text: 'ok', hasThinking: false, stopReason: 'stop' },
      ],
    });
    daemon.handleBeacon({
      kind: 'ui_prompt_start',
      agentType: 'pi',
      sessionId: 'sess-settled-wait',
      cwd: '/Users/dev/proj',
      promptMessage: '残留弹窗',
      ts: now + 30,
    });
    now += 15_000;
    daemon.checkStalled();
    expect(daemon.getSnapshots().find((s) => s.sessionId === 'sess-settled-wait')?.liveState).toBe(
      'idle',
    );

    // 3) 纯 beacon 僵尸 waiting_user（无事实且无挂起交互）：超过 3 分钟自动恢复为 idle
    daemon.handleBeacon({
      kind: 'ui_prompt_start',
      agentType: 'claude-code',
      sessionId: 'sess-zombie-wait',
      cwd: '/Users/dev/proj',
      promptMessage: '已强杀进程',
      ts: now,
    });
    now += 185_000;
    daemon.checkStalled();
    const healedZombie = daemon.getSnapshots().find((s) => s.sessionId === 'sess-zombie-wait');
    expect(healedZombie?.liveState).toBe('idle');
    expect(healedZombie?.waitingPrompt).toBeUndefined();

    // 4) 长时间无活动的 stalled 会话超过 IDLE_INACTIVE_AFTER_MS 自动收口为 aborted 并退居 isActive = false
    daemon.handleBeacon({
      kind: 'user_prompt_submit',
      agentType: 'pi',
      sessionId: 'sess-killed-stalled',
      cwd: '/Users/dev/proj',
      ts: now,
    });
    now += 10_000;
    daemon.checkStalled();
    const stalledActive = daemon.getSnapshots().find((s) => s.sessionId === 'sess-killed-stalled');
    expect(stalledActive?.liveState).toBe('stalled');
    expect(stalledActive?.isActive).toBe(true);

    now += IDLE_INACTIVE_AFTER_MS + 1_000;
    daemon.checkStalled();
    const stalledRetired = daemon.getSnapshots().find((s) => s.sessionId === 'sess-killed-stalled');
    expect(stalledRetired?.liveState).toBe('aborted');
    expect(stalledRetired?.isActive).toBe(false);
    expect(stalledRetired?.activeTool).toBeUndefined();
  });

  it('handleInteractionRequest 消除 workdir 占位名（Multica 拼接 Issue + 仓库名），且 deny 理由注入续改不中止指令', async () => {
    const bus = await startBus();
    const ui = await connectUi(bus.socketPath);

    const wsUuid = '019d57d5-a8b9-7e10-810e-a76f9eb2953c';
    const workdirCwd = `/Users/dev/multica_workspaces/${wsUuid}/a1b2c3d4/workdir`;
    bus.daemon.handleBatch({
      sessionId: 'sess-multica-1851',
      agentType: 'pi',
      cwd: workdirCwd,
      events: [
        {
          kind: 'session_meta',
          id: 'm1',
          parentId: null,
          ts: TS,
          sessionId: 'sess-multica-1851',
          cwd: workdirCwd,
          agentType: 'pi',
        },
        {
          kind: 'user_prompt',
          id: 'u1',
          parentId: 'm1',
          ts: TS + 10,
          text: 'You are running as a local coding agent for a Multica workspace.\nYour assigned issue ID is: 11111111-2222-3333-4444-555555551851',
        },
        {
          kind: 'action_started',
          id: 'a1',
          parentId: 'u1',
          ts: TS + 20,
          callId: 'c1',
          tool: 'bash',
          category: 'inspect',
          command: 'multica issue get 11111111-2222-3333-4444-555555551851 --issue TRA-1851',
        },
      ],
    });

    const reqPromise = bus.daemon.handleInteractionRequest(
      permissionRequest({
        requestId: 'req-workdir-clean-1',
        sessionId: 'sess-multica-1851',
        cwd: workdirCwd,
        projectName: 'workdir',
        command: 'cd /work/project/web_app_checkout && git commit -m "feat: fix"',
      }),
      { hasSubscribers: true },
    );

    const promptMsg = await waitFor(
      () =>
        ui.messages.find(
          (m): m is Extract<IpcServerMessage, { type: 'interaction_prompt' }> =>
            m.type === 'interaction_prompt' && m.request.requestId === 'req-workdir-clean-1',
        ),
      'UI 收到清洗后的 interaction_prompt',
    );
    expect(promptMsg.request.projectName).toBe('TRA-1851 · web_app_checkout');
    expect(promptMsg.request.projectName).not.toBe('workdir');

    ui.send({
      type: 'interaction_response',
      response: {
        requestId: 'req-workdir-clean-1',
        action: 'deny',
        reason: '请先补充边界单测',
      },
    });
    const res = await reqPromise;
    expect(res.action).toBe('deny');
    expect(res.reason).toContain('请先补充边界单测');
    expect(res.reason).toContain('请不要中止当前任务');
    expect(res.reason).toContain('重新验证后再继续');
  });
});
