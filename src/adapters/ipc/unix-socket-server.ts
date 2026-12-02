// ============================================================================
// Unix Domain Socket NDJSON 双向总线（IpcServerPort 的 Node 实现）
//
// 设计要点：
// - 服务端只做“行协议 + 路由”，领域逻辑全部通过 IpcServerHandlers 注入，
//   保持六边形架构依赖方向（adapters -> ports）。
// - 面向“短连接发完即关”（Pi 心跳扩展）与“长连接订阅”（SwiftUI 灵动岛 / CLI watch）
//   两种形态：短连接的任何写回失败都必须被吞掉，绝不冒泡成进程级异常。
// ============================================================================

import { chmodSync, lstatSync, unlinkSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import type { Server, Socket } from 'node:net';

import type {
  AssetDecisionAction,
  AssetDecisionRequest,
} from '../../domain/types.js';
import type {
  BeaconEvent,
  BeaconEventKind,
  InteractionAction,
  InteractionRequest,
  InteractionResponse,
  IpcClientMessage,
  IpcServerHandlers,
  IpcServerMessage,
  IpcServerPort,
} from '../../ports/index.js';

const DEFAULT_MAX_LINE_BYTES = 1024 * 1024;
/** 交互请求默认存活时长（hook 未提供 expiresAt 时的兜底）。 */
const DEFAULT_INTERACTION_TTL_MS = 120_000;
const INTERACTION_KINDS: ReadonlySet<string> = new Set(['permission', 'question']);
const INTERACTION_ACTIONS: ReadonlySet<string> = new Set([
  'allow',
  'deny',
  'answer',
  'fallback_native',
]);
const ASSET_DECISION_ACTIONS: ReadonlySet<string> = new Set(['promote', 'dismiss']);
/** 探测“残留 socket 文件背后是否还有活着的 Daemon”的超时（毫秒）。 */
const SOCKET_PROBE_TIMEOUT_MS = 300;
const WINDOWS_PIPE_PREFIX = '\\\\.\\pipe\\';

/**
 * 默认 socket 路径：优先 AGENT_PULSE_SOCKET_PATH，其次按 uid 隔离的 /tmp 文件。
 * Windows 无路径化 Unix Socket，回落 named pipe。
 */
export function defaultSocketPath(): string {
  const fromEnv = process.env.AGENT_PULSE_SOCKET_PATH;
  if (typeof fromEnv === 'string' && fromEnv.trim().length > 0) {
    return fromEnv.trim();
  }
  if (process.platform === 'win32') {
    return `${WINDOWS_PIPE_PREFIX}agent-pulse`;
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  return `/tmp/agent-pulse-${uid}.sock`;
}

export interface UnixSocketServerOptions {
  readonly socketPath?: string;
  /** 单行 NDJSON 上限，默认 1MB；超限直接断开该连接，保护服务端内存。 */
  readonly maxLineBytes?: number;
}

interface ClientState {
  readonly socket: Socket;
  buffer: Buffer;
  subscribed: boolean;
  closed: boolean;
}

function isWindowsPipePath(socketPath: string): boolean {
  return socketPath.startsWith(WINDOWS_PIPE_PREFIX);
}

/**
 * 探测 socket 文件后面是否真有 Daemon 在 listen。
 * 连接成功 => 有活着的实例；连接失败/超时 => 陈旧死文件。
 */
function probeSocketAlive(socketPath: string): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const probe = createConnection(socketPath);
    const finish = (alive: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      probe.removeAllListeners();
      probe.destroy();
      resolve(alive);
    };
    const timer = setTimeout(() => finish(false), SOCKET_PROBE_TIMEOUT_MS);
    if (typeof timer.unref === 'function') timer.unref();
    probe.once('connect', () => finish(true));
    probe.once('error', () => finish(false));
  });
}

/**
 * 服务端收到的 beacon 事件来自不可信客户端：做最小必要字段校验后补默认值，
 * 保证进入领域层（handlers.onBeacon）的对象形状稳定。
 */
function normalizeBeaconEvent(raw: unknown): BeaconEvent | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const candidate = raw as Record<string, unknown>;
  const kind = candidate.kind;
  const sessionId = candidate.sessionId;
  if (typeof kind !== 'string' || kind.length === 0) return null;
  if (typeof sessionId !== 'string' || sessionId.length === 0) return null;
  const rawTs = candidate.ts;
  const ts = typeof rawTs === 'number' && Number.isFinite(rawTs) ? rawTs : Date.now();
  const rawAgent = candidate.agentType;
  const agentType =
    typeof rawAgent === 'string' && rawAgent.length > 0 ? rawAgent : 'pi';
  return {
    ...candidate,
    kind: kind as BeaconEventKind,
    agentType,
    sessionId,
    ts,
  } as BeaconEvent;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** Readable project label from cwd（与服务端其它层保持同一口径的兜底）。 */
function projectNameOf(cwd: string): string {
  const normalized = cwd.replace(/\\/g, '/').replace(/\/+$/u, '');
  if (normalized.length === 0) return 'unknown';
  const index = normalized.lastIndexOf('/');
  const tail = index >= 0 ? normalized.slice(index + 1) : normalized;
  return tail.length === 0 ? normalized : tail;
}

/**
 * 交互请求来自不可信的 hook/extension 客户端：只做「必要字段」硬校验
 * （`requestId` / `kind` / `toolName`），其余字段补默认值，
 * 保证进入领域层（Daemon）的对象形状稳定，绝不因为缺字段抛异常。
 */
function normalizeInteractionRequest(raw: unknown): InteractionRequest | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const candidate = raw as Record<string, unknown>;
  const requestId = nonEmptyString(candidate.requestId);
  if (requestId === undefined) return null;
  const kind = nonEmptyString(candidate.kind);
  if (kind === undefined || !INTERACTION_KINDS.has(kind)) return null;
  const toolName = nonEmptyString(candidate.toolName);
  if (toolName === undefined) return null;

  const cwd = nonEmptyString(candidate.cwd) ?? '';
  const createdAt = finiteNumber(candidate.createdAt) ?? Date.now();
  const expiresAt = finiteNumber(candidate.expiresAt) ?? createdAt + DEFAULT_INTERACTION_TTL_MS;
  return {
    ...candidate,
    requestId,
    kind: kind as InteractionRequest['kind'],
    agentType: nonEmptyString(candidate.agentType) ?? 'unknown',
    sessionId: nonEmptyString(candidate.sessionId) ?? '',
    cwd,
    projectName: nonEmptyString(candidate.projectName) ?? projectNameOf(cwd),
    toolName,
    createdAt,
    expiresAt,
  } as InteractionRequest;
}

/** 交互回执的最小校验：`requestId` 非空 + `action` 在允许集合内。 */
function normalizeInteractionResponse(raw: unknown): InteractionResponse | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const candidate = raw as Record<string, unknown>;
  const requestId = nonEmptyString(candidate.requestId);
  if (requestId === undefined) return null;
  const action = nonEmptyString(candidate.action);
  if (action === undefined || !INTERACTION_ACTIONS.has(action)) return null;
  return { ...candidate, requestId, action: action as InteractionAction } as InteractionResponse;
}

/** 资产沉淀决策校验：`candidateId` 非空 + `action` 为 promote/dismiss。 */
function normalizeAssetDecisionRequest(raw: unknown): AssetDecisionRequest | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const candidate = raw as Record<string, unknown>;
  const candidateId = nonEmptyString(candidate.candidateId);
  if (candidateId === undefined) return null;
  const action = nonEmptyString(candidate.action);
  if (action === undefined || !ASSET_DECISION_ACTIONS.has(action)) return null;
  const targetOptionId = nonEmptyString(candidate.targetOptionId);
  return {
    candidateId,
    action: action as AssetDecisionAction,
    ...(targetOptionId === undefined ? {} : { targetOptionId }),
  };
}

export class UnixSocketServer implements IpcServerPort {
  readonly socketPath: string;

  private readonly maxLineBytes: number;
  private readonly clients = new Set<ClientState>();
  /** requestId → 发起该交互请求的连接（等待期间断开要能反查并清理幽灵卡）。 */
  private readonly interactionRequesters = new Map<string, ClientState>();
  private server: Server | null = null;
  private handlers: IpcServerHandlers | null = null;
  private started = false;

  constructor(options?: UnixSocketServerOptions) {
    this.socketPath = options?.socketPath ?? defaultSocketPath();
    const maxLineBytes = options?.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;
    this.maxLineBytes = maxLineBytes > 0 ? maxLineBytes : DEFAULT_MAX_LINE_BYTES;
  }

  async start(handlers: IpcServerHandlers): Promise<void> {
    if (this.started) {
      throw new Error(`Unix Socket 服务端已启动（${this.socketPath}），禁止重复 start`);
    }
    this.handlers = handlers;

    if (!isWindowsPipePath(this.socketPath)) {
      await this.prepareSocketPath();
    }

    const server = createServer((socket) => this.handleConnection(socket));
    this.server = server;
    // listen 之后仍需一个常驻 error 监听，避免运行时错误变成未捕获异常。
    server.on('error', () => {
      /* 已通过 start() 的 Promise 上报首错；后续错误不打断既有连接 */
    });

    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => {
        server.removeListener('listening', onListening);
        reject(error);
      };
      const onListening = (): void => {
        server.removeListener('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(this.socketPath);
    });

    if (!isWindowsPipePath(this.socketPath)) {
      // 仅当前用户可读写；失败不致命（某些容器/文件系统不支持 chmod）。
      try {
        chmodSync(this.socketPath, 0o600);
      } catch {
        /* 忽略：权限加固属于尽力而为 */
      }
    }

    this.started = true;
  }

  broadcast(message: IpcServerMessage): void {
    let payload: string;
    try {
      payload = `${JSON.stringify(message)}\n`;
    } catch {
      return;
    }
    for (const state of [...this.clients]) {
      if (!state.subscribed) continue;
      if (!this.writeRaw(state, payload)) {
        this.dropClient(state);
      }
    }
  }

  async stop(): Promise<void> {
    // 交互请求的 Promise 链要多跳微任务才落定（daemon resolve -> handler promise -> settle 写回），
    // 所以先让已决的请求把 `interaction_result` 写回 socket，再处理真正还挂着的。
    await this.settleMicrotasks();
    // 仍未落定的按「请求方已断开」收口，避免 Daemon 侧遗留幽灵确认卡。
    this.abortPendingInteractions();
    await this.settleMicrotasks();
    for (const state of [...this.clients]) {
      this.dropClient(state);
    }
    this.clients.clear();

    const server = this.server;
    this.server = null;
    this.started = false;
    this.handlers = null;

    if (server !== null) {
      await new Promise<void>((resolve) => {
        try {
          server.close(() => resolve());
        } catch {
          resolve();
        }
      });
    }

    if (!isWindowsPipePath(this.socketPath)) {
      try {
        const stats = lstatSync(this.socketPath);
        if (stats.isSocket()) unlinkSync(this.socketPath);
      } catch {
        /* 文件已不存在或无权删除：忽略 */
      }
    }
  }

  getSubscriberCount(): number {
    let count = 0;
    for (const state of this.clients) {
      if (state.subscribed && !state.closed) count += 1;
    }
    return count;
  }

  // --------------------------------------------------------------------------
  // 启动前清理陈旧 socket 文件
  // --------------------------------------------------------------------------

  private async prepareSocketPath(): Promise<void> {
    let stats;
    try {
      stats = lstatSync(this.socketPath);
    } catch {
      return; // 路径干净，直接 listen
    }

    if (stats.isDirectory()) {
      throw new Error(`Unix Socket 路径被目录占用，请换路径：${this.socketPath}`);
    }

    if (!stats.isSocket()) {
      // 普通文件 / 符号链接等残留占位：直接清理（不跟随符号链接，lstat 保证）。
      try {
        unlinkSync(this.socketPath);
      } catch {
        /* 清理失败则由 listen 报出真实错误 */
      }
      return;
    }

    const alive = await probeSocketAlive(this.socketPath);
    if (alive) {
      throw new Error(
        `Unix Socket 已被占用（${this.socketPath}）：已有 AgentPulse Daemon 在运行`,
      );
    }

    // 陈旧死 socket 文件：安全 unlink 后重新 listen。
    try {
      unlinkSync(this.socketPath);
    } catch {
      /* 清理失败则由 listen 报出真实错误 */
    }
  }

  // --------------------------------------------------------------------------
  // 连接生命周期
  // --------------------------------------------------------------------------

  private handleConnection(socket: Socket): void {
    const state: ClientState = {
      socket,
      buffer: Buffer.alloc(0),
      subscribed: false,
      closed: false,
    };
    this.clients.add(state);

    socket.on('data', (chunk: Buffer) => this.consume(state, chunk));
    // 短连接发完即关会触发 EPIPE/ECONNRESET：必须消费掉，绝不让它变成未捕获异常。
    socket.on('error', () => this.dropClient(state));
    socket.on('close', () => this.dropClient(state));
  }

  private dropClient(state: ClientState): void {
    if (state.closed) return;
    state.closed = true;
    state.subscribed = false;
    this.clients.delete(state);
    // 请求方在等待期间断开：通知 Daemon 把该请求 resolve 成 fallback_native，
    // 否则灵动岛会永远挂着一张没人能回答的确认卡。
    for (const [requestId, requester] of [...this.interactionRequesters]) {
      if (requester !== state) continue;
      this.interactionRequesters.delete(requestId);
      this.notifyInteractionCleanup(requestId, 'requester_disconnected');
    }
    if (!state.socket.destroyed) {
      try {
        state.socket.destroy();
      } catch {
        /* 忽略 */
      }
    }
  }

  // --------------------------------------------------------------------------
  // NDJSON 行拆包（粘包 / 分片 / 超长行保护）
  // --------------------------------------------------------------------------

  private consume(state: ClientState, chunk: Buffer): void {
    if (state.closed) return;

    state.buffer =
      state.buffer.length === 0 ? chunk : Buffer.concat([state.buffer, chunk]);

    for (;;) {
      const newlineIndex = state.buffer.indexOf(0x0a);
      if (newlineIndex === -1) break;

      const lineBuffer = state.buffer.subarray(0, newlineIndex);
      state.buffer = state.buffer.subarray(newlineIndex + 1);

      if (lineBuffer.length > this.maxLineBytes) {
        this.failConnection(state, `单行 NDJSON 超过上限 ${this.maxLineBytes} 字节`);
        return;
      }
      this.handleLine(state, lineBuffer.toString('utf8'));
      if (state.closed) return;
    }

    if (state.buffer.length > this.maxLineBytes) {
      this.failConnection(state, `单行 NDJSON 超过上限 ${this.maxLineBytes} 字节`);
    }
  }

  private failConnection(state: ClientState, message: string): void {
    this.write(state, { type: 'error', message, ts: Date.now() });
    this.dropClient(state);
  }

  private handleLine(state: ClientState, line: string): void {
    const trimmed = line.trim();
    if (trimmed.length === 0) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      this.write(state, {
        type: 'error',
        message: '无法解析的 NDJSON 行（JSON 语法错误）',
        ts: Date.now(),
      });
      return;
    }

    if (typeof parsed !== 'object' || parsed === null) {
      this.write(state, {
        type: 'error',
        message: 'NDJSON 行必须是 JSON 对象',
        ts: Date.now(),
      });
      return;
    }

    const message = parsed as IpcClientMessage;
    const type = (parsed as { type?: unknown }).type;
    if (typeof type !== 'string' || type.length === 0) {
      this.write(state, {
        type: 'error',
        message: '缺少消息 type 字段',
        ts: Date.now(),
      });
      return;
    }

    switch (message.type) {
      case 'subscribe':
        state.subscribed = true;
        this.replySnapshot(state);
        return;
      case 'get_snapshot':
        this.replySnapshot(state);
        return;
      case 'ping':
        this.write(state, { type: 'pong', ts: Date.now() });
        return;
      case 'beacon':
        this.handleBeacon(state, message);
        return;
      case 'request_diagnose':
        this.handleRequestDiagnose(state, message);
        return;
      case 'interaction_request':
        this.handleInteractionRequest(state, message);
        return;
      case 'interaction_response':
        this.handleInteractionResponse(state, message);
        return;
      case 'asset_decision':
        this.handleAssetDecision(state, message);
        return;
      default:
        this.write(state, {
          type: 'error',
          message: `未知消息类型：${type}`,
          ts: Date.now(),
        });
    }
  }

  // --------------------------------------------------------------------------
  // 消息处理
  // --------------------------------------------------------------------------

  private replySnapshot(state: ClientState): void {
    const sessions = this.handlers?.getSnapshot() ?? [];
    const workspaces = this.handlers?.getWorkspaces?.();
    const notch = this.handlers?.getNotch?.();
    const llmUsage = this.handlers?.getUsageSummary?.();
    const pendingInteractions = this.handlers?.getPendingInteractions?.();
    const assetCandidates = this.handlers?.getAssetCandidates?.();
    this.write(state, {
      type: 'snapshot',
      sessions,
      ...(workspaces === undefined ? {} : { workspaces }),
      ...(notch === undefined ? {} : { notch }),
      ...(llmUsage === undefined ? {} : { llmUsage }),
      // 新连上来的 UI 必须能重建未处理的确认卡（空数组与缺字段等价，省略保持协议精简）。
      ...(pendingInteractions === undefined || pendingInteractions.length === 0
        ? {}
        : { pendingInteractions }),
      ...(assetCandidates === undefined || assetCandidates.length === 0
        ? {}
        : { assetCandidates }),
      ts: Date.now(),
    });
    if (assetCandidates !== undefined) {
      this.write(state, {
        type: 'asset_candidates_update',
        assetCandidates,
        ts: Date.now(),
      });
    }
  }

  private handleBeacon(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'beacon' }>,
  ): void {
    const event = normalizeBeaconEvent(message.event);
    if (event === null) {
      this.write(state, {
        type: 'error',
        message: 'beacon 事件缺少必要字段（kind / sessionId）',
        ts: Date.now(),
      });
      return;
    }

    const handlers = this.handlers;
    if (handlers === null) {
      this.write(state, {
        type: 'ack',
        requestType: 'beacon',
        ok: false,
        detail: '服务端尚未就绪',
        ts: Date.now(),
      });
      return;
    }

    try {
      handlers.onBeacon(event);
      this.write(state, {
        type: 'ack',
        requestType: 'beacon',
        ok: true,
        ts: Date.now(),
      });
    } catch (error) {
      this.write(state, {
        type: 'ack',
        requestType: 'beacon',
        ok: false,
        detail: (error as Error).message,
        ts: Date.now(),
      });
    }
  }

  private handleRequestDiagnose(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'request_diagnose' }>,
  ): void {
    const sessionId = typeof message.sessionId === 'string' ? message.sessionId : '';
    if (sessionId.length === 0) {
      this.write(state, {
        type: 'error',
        message: 'request_diagnose 缺少 sessionId',
        ts: Date.now(),
      });
      return;
    }

    const episodeId =
      typeof message.episodeId === 'string' ? message.episodeId : undefined;
    const turnId =
      typeof message.turnId === 'string' ? message.turnId : undefined;

    const handlers = this.handlers;
    const diagnose = handlers?.onRequestDiagnose;
    if (diagnose === undefined) {
      this.write(state, {
        type: 'ack',
        requestType: 'request_diagnose',
        ok: false,
        detail: '诊断处理器未注册',
        ts: Date.now(),
      });
      return;
    }

    void Promise.resolve()
      .then(() => diagnose(sessionId, episodeId, turnId))
      .then(() => {
        this.write(state, {
          type: 'ack',
          requestType: 'request_diagnose',
          ok: true,
          ts: Date.now(),
        });
      })
      .catch((error: unknown) => {
        this.write(state, {
          type: 'ack',
          requestType: 'request_diagnose',
          ok: false,
          detail: (error as Error).message,
          ts: Date.now(),
        });
      });
  }

  // --------------------------------------------------------------------------
  // 交互总线：hook 阻塞提问 ⇄ Daemon ⇄ 灵动岛 UI
  // --------------------------------------------------------------------------

  /** 除请求方自己以外，是否有活着的 UI 订阅者（决定要不要等用户回答）。 */
  private hasSubscriberOtherThan(state: ClientState): boolean {
    for (const candidate of this.clients) {
      if (candidate === state) continue;
      if (!candidate.subscribed || candidate.closed) continue;
      return true;
    }
    return false;
  }

  private notifyInteractionCleanup(requestId: string, reason: string): void {
    try {
      this.handlers?.onInteractionResponse?.({
        requestId,
        action: 'fallback_native',
        reason,
      });
    } catch {
      /* 清理失败绝不影响连接生命周期 */
    }
  }

  /** 让排在微任务队列里的 Promise 链跑完（setImmediate 会清空整轮微任务）。 */
  private async settleMicrotasks(): Promise<void> {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }

  /** 服务端停机：把还在等回答的请求全部标记成「请求方已断开」。 */
  private abortPendingInteractions(): void {
    const pending = [...this.interactionRequesters.keys()];
    this.interactionRequesters.clear();
    for (const requestId of pending) {
      this.notifyInteractionCleanup(requestId, 'requester_disconnected');
    }
  }

  private handleInteractionRequest(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'interaction_request' }>,
  ): void {
    const request = normalizeInteractionRequest(message.request);
    if (request === null) {
      this.write(state, {
        type: 'error',
        message: 'interaction_request 缺少必要字段（requestId / kind / toolName）',
        ts: Date.now(),
      });
      return;
    }

    // 单播回执：请求 socket 已关就丢掉，绝不写回幽灵连接。
    const settle = (response: InteractionResponse): void => {
      if (this.interactionRequesters.get(request.requestId) !== state) return;
      this.interactionRequesters.delete(request.requestId);
      if (state.closed) return;
      this.write(state, { type: 'interaction_result', response, ts: Date.now() });
    };

    const handler = this.handlers?.onInteractionRequest;
    if (handler === undefined) {
      // 没注入 handler：不等，直接让 hook 回退原生弹窗。
      if (!state.closed) {
        this.write(state, {
          type: 'interaction_result',
          response: {
            requestId: request.requestId,
            action: 'fallback_native',
            reason: 'daemon_no_handler',
          },
          ts: Date.now(),
        });
      }
      return;
    }

    const hasSubscribers = this.hasSubscriberOtherThan(state);
    this.interactionRequesters.set(request.requestId, state);
    void Promise.resolve()
      .then(() => handler(request, { hasSubscribers }))
      .then(
        (response) => settle(response),
        (error: unknown) =>
          settle({
            requestId: request.requestId,
            action: 'fallback_native',
            reason: `daemon_handler_error: ${(error as Error).message}`,
          }),
      );
  }

  private handleInteractionResponse(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'interaction_response' }>,
  ): void {
    const response = normalizeInteractionResponse(message.response);
    if (response === null) {
      this.write(state, {
        type: 'error',
        message: 'interaction_response 缺少必要字段（requestId / action）',
        ts: Date.now(),
      });
      return;
    }

    try {
      this.handlers?.onInteractionResponse?.(response);
    } catch (error) {
      this.write(state, {
        type: 'ack',
        requestType: 'interaction_response',
        ok: false,
        detail: (error as Error).message,
        ts: Date.now(),
      });
      return;
    }
    this.write(state, {
      type: 'ack',
      requestType: 'interaction_response',
      ok: true,
      ts: Date.now(),
    });
  }

  private handleAssetDecision(
    state: ClientState,
    message: Extract<IpcClientMessage, { type: 'asset_decision' }>,
  ): void {
    const decision = normalizeAssetDecisionRequest(message.decision);
    if (decision === null) {
      this.write(state, {
        type: 'error',
        message: 'asset_decision 缺少必要字段（candidateId / action）',
        ts: Date.now(),
      });
      return;
    }

    const handler = this.handlers?.onAssetDecision;
    if (handler === undefined) {
      this.write(state, {
        type: 'ack',
        requestType: 'asset_decision',
        ok: false,
        detail: '资产工作台处理器未注册',
        ts: Date.now(),
      });
      return;
    }

    void Promise.resolve()
      .then(() => handler(decision))
      .then((result) => {
        this.write(state, {
          type: 'ack',
          requestType: 'asset_decision',
          ok: result.ok,
          detail: result.message,
          ts: Date.now(),
        });
        this.broadcast({
          type: 'asset_candidates_update',
          assetCandidates: this.handlers?.getAssetCandidates?.() ?? [],
          lastDecision: result,
          ts: Date.now(),
        });
      })
      .catch((error: unknown) => {
        this.write(state, {
          type: 'ack',
          requestType: 'asset_decision',
          ok: false,
          detail: (error as Error).message,
          ts: Date.now(),
        });
      });
  }

  // --------------------------------------------------------------------------
  // 安全写入
  // --------------------------------------------------------------------------

  private write(state: ClientState, message: IpcServerMessage): void {
    let payload: string;
    try {
      payload = `${JSON.stringify(message)}\n`;
    } catch {
      return;
    }
    if (!this.writeRaw(state, payload)) {
      this.dropClient(state);
    }
  }

  private writeRaw(state: ClientState, payload: string): boolean {
    if (state.closed) return false;
    const socket = state.socket;
    if (socket.destroyed || !socket.writable) return false;
    try {
      socket.write(payload);
      return true;
    } catch {
      return false;
    }
  }
}
