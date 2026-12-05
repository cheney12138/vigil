// ============================================================================
// Unix Domain Socket NDJSON 客户端（SwiftUI 灵动岛 / CLI watch / 诊断触发）
//
// 设计要点：
// - 长连接 + 自动重连：Daemon 重启（M3 常态）后客户端自愈，调用方不必关心。
// - 行拆包复用与服务端一致的策略（粘包 / 分片），保证协议对偶。
// ============================================================================

import { createConnection } from 'node:net';
import type { Socket } from 'node:net';

import type { IpcClientMessage, IpcServerMessage } from '../../ports/index.js';
import { defaultSocketPath } from './unix-socket-server.js';

const DEFAULT_RECONNECT_INTERVAL_MS = 1500;
const DEFAULT_MAX_RECONNECT_INTERVAL_MS = 30_000;
const MIN_RECONNECT_INTERVAL_MS = 50;
export const MAX_IPC_LINE_BYTES = 4 * 1024 * 1024;

export type UnixSocketClientStatus = 'connected' | 'disconnected';

export interface UnixSocketClientOptions {
  readonly socketPath?: string;
  /** 连上即发 { type: 'subscribe' }，默认 true。 */
  readonly autoSubscribe?: boolean;
  /** 断线后自动重连（仅针对曾经成功连上过的连接；若开启 reconnectOnInitialFailure 则首次失败也重连），默认 true。 */
  readonly reconnect?: boolean;
  /** 首次 connect() 连不上时也按指数退避重连，避免 Daemon 启动竞态永久断开，默认 false。 */
  readonly reconnectOnInitialFailure?: boolean;
  /** 初始重连间隔，默认 1500ms。 */
  readonly reconnectIntervalMs?: number;
  /** 指数退避最大重连间隔，默认 30000ms。 */
  readonly maxReconnectIntervalMs?: number;
  /** 单行 NDJSON 最大字节上限（默认 4MB），超限丢弃该行防 OOM。 */
  readonly maxLineBytes?: number;
}

export class UnixSocketClient {
  readonly socketPath: string;

  private readonly autoSubscribe: boolean;
  private readonly reconnectEnabled: boolean;
  private readonly reconnectOnInitialFailure: boolean;
  private readonly reconnectIntervalMs: number;
  private readonly maxReconnectIntervalMs: number;
  private readonly maxLineBytes: number;

  private socket: Socket | null = null;
  private connected = false;
  private closedByUser = false;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectAttempt = 0;
  private buffer: Buffer = Buffer.alloc(0);
  private discardingOversizedLine = false;

  private readonly messageListeners = new Set<
    (message: IpcServerMessage) => void
  >();
  private readonly statusListeners = new Set<
    (status: UnixSocketClientStatus) => void
  >();

  constructor(options?: UnixSocketClientOptions) {
    this.socketPath = options?.socketPath ?? defaultSocketPath();
    this.autoSubscribe = options?.autoSubscribe ?? true;
    this.reconnectEnabled = options?.reconnect ?? true;
    this.reconnectOnInitialFailure = options?.reconnectOnInitialFailure ?? false;
    const interval =
      options?.reconnectIntervalMs ?? DEFAULT_RECONNECT_INTERVAL_MS;
    this.reconnectIntervalMs = Math.max(
      MIN_RECONNECT_INTERVAL_MS,
      Number.isFinite(interval) ? interval : DEFAULT_RECONNECT_INTERVAL_MS,
    );
    const maxInterval =
      options?.maxReconnectIntervalMs ?? DEFAULT_MAX_RECONNECT_INTERVAL_MS;
    this.maxReconnectIntervalMs = Math.max(
      this.reconnectIntervalMs,
      Number.isFinite(maxInterval) ? maxInterval : DEFAULT_MAX_RECONNECT_INTERVAL_MS,
    );
    const rawMaxLine = options?.maxLineBytes ?? MAX_IPC_LINE_BYTES;
    this.maxLineBytes =
      Number.isFinite(rawMaxLine) && rawMaxLine > 0 ? Math.floor(rawMaxLine) : MAX_IPC_LINE_BYTES;
  }

  /**
   * 建立连接。
   * 默认在首次连接失败时 reject，由调用方决定是否重试；
   * 若启用 `reconnectOnInitialFailure` 且 `reconnect !== false`，首次失败会转入指数退避后台重连并正常返回。
   */
  async connect(): Promise<void> {
    this.closedByUser = false;
    this.reconnectAttempt = 0;
    this.clearReconnectTimer();
    try {
      await this.openOnce();
    } catch (error) {
      if (this.reconnectOnInitialFailure && this.reconnectEnabled && !this.closedByUser) {
        this.scheduleReconnect();
        return;
      }
      throw error;
    }
  }

  send(message: IpcClientMessage): boolean {
    const socket = this.socket;
    if (!this.connected || socket === null || socket.destroyed || !socket.writable) {
      return false;
    }
    try {
      socket.write(`${JSON.stringify(message)}\n`);
      return true;
    } catch {
      return false;
    }
  }

  onMessage(listener: (message: IpcServerMessage) => void): () => void {
    this.messageListeners.add(listener);
    return () => {
      this.messageListeners.delete(listener);
    };
  }

  onStatus(listener: (status: UnixSocketClientStatus) => void): () => void {
    this.statusListeners.add(listener);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  close(): void {
    this.closedByUser = true;
    this.reconnectAttempt = 0;
    this.clearReconnectTimer();

    const wasConnected = this.connected;
    this.connected = false;
    const socket = this.socket;
    this.socket = null;
    this.buffer = Buffer.alloc(0);
    this.discardingOversizedLine = false;

    if (socket !== null && !socket.destroyed) {
      try {
        socket.removeAllListeners();
        socket.destroy();
      } catch {
        /* 忽略 */
      }
    }

    if (wasConnected) {
      this.emitStatus('disconnected');
    }
  }

  // --------------------------------------------------------------------------
  // 内部实现
  // --------------------------------------------------------------------------

  private openOnce(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const socket = createConnection(this.socketPath);
      this.socket = socket;
      this.buffer = Buffer.alloc(0);
      this.discardingOversizedLine = false;

      let settled = false;

      socket.once('connect', () => {
        settled = true;
        this.reconnectAttempt = 0;
        this.connected = true;
        this.emitStatus('connected');
        if (this.autoSubscribe) {
          this.send({ type: 'subscribe' });
        }
        resolve();
      });

      socket.on('data', (chunk: Buffer) => this.consume(chunk));

      socket.on('error', (error: Error) => {
        if (!settled) {
          settled = true;
          this.connected = false;
          if (this.socket === socket) this.socket = null;
          reject(
            new Error(
              `连接 Vigil Daemon 失败（${this.socketPath}）：${error.message}`,
            ),
          );
          return;
        }
        // 已连接的后续错误统一由 close 事件收口（重连/通知）。
      });

      socket.on('close', () => {
        const wasConnected = this.connected;
        this.connected = false;
        if (this.socket === socket) this.socket = null;
        this.buffer = Buffer.alloc(0);
        this.discardingOversizedLine = false;

        if (!settled) {
          settled = true;
          reject(new Error(`连接 Vigil Daemon 失败（${this.socketPath}）：连接已关闭`));
        }

        if (wasConnected) {
          this.emitStatus('disconnected');
        }

        if (!this.closedByUser && this.reconnectEnabled && wasConnected) {
          this.scheduleReconnect();
        }
      });
    });
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer !== null || this.closedByUser) return;
    const exponent = Math.min(this.reconnectAttempt, 16);
    const delay = Math.min(
      this.maxReconnectIntervalMs,
      Math.round(this.reconnectIntervalMs * 2 ** exponent),
    );
    const timer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.closedByUser) return;
      void this.openOnce().catch(() => {
        this.reconnectAttempt += 1;
        this.scheduleReconnect();
      });
    }, delay);
    if (typeof timer.unref === 'function') timer.unref();
    this.reconnectTimer = timer;
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer === null) return;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
  }

  private consume(chunk: Buffer): void {
    let remaining = chunk;

    while (remaining.length > 0) {
      if (this.discardingOversizedLine) {
        const nl = remaining.indexOf(0x0a);
        if (nl === -1) {
          // 仍在超长无换行流中：直接丢弃整块，保持缓冲为 0 字节防 OOM
          return;
        }
        this.discardingOversizedLine = false;
        remaining = remaining.subarray(nl + 1);
        continue;
      }

      const firstNewline = remaining.indexOf(0x0a);
      if (
        (firstNewline === -1 && this.buffer.length + remaining.length > this.maxLineBytes) ||
        (firstNewline !== -1 && this.buffer.length + firstNewline > this.maxLineBytes)
      ) {
        // 丢弃当前超长行并恢复，防止恶意或损坏流撑爆内存
        this.buffer = Buffer.alloc(0);
        if (firstNewline === -1) {
          this.discardingOversizedLine = true;
          return;
        }
        remaining = remaining.subarray(firstNewline + 1);
        continue;
      }

      const sliceToAppend =
        firstNewline === -1 ? remaining : remaining.subarray(0, remaining.length);
      this.buffer =
        this.buffer.length === 0 ? sliceToAppend : Buffer.concat([this.buffer, sliceToAppend]);
      remaining = Buffer.alloc(0);

      for (;;) {
        const newlineIndex = this.buffer.indexOf(0x0a);
        if (newlineIndex === -1) break;

        const lineBuffer = this.buffer.subarray(0, newlineIndex);
        this.buffer = this.buffer.subarray(newlineIndex + 1);

        if (lineBuffer.length > this.maxLineBytes) {
          continue;
        }

        const line = lineBuffer.toString('utf8').trim();
        if (line.length === 0) continue;

        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          continue; // 坏行丢弃，不影响后续消息
        }
        if (typeof parsed !== 'object' || parsed === null) continue;

        const message = parsed as IpcServerMessage;
        for (const listener of [...this.messageListeners]) {
          try {
            listener(message);
          } catch {
            /* 单个监听器异常不得影响其他订阅者 */
          }
        }
      }

      if (this.buffer.length > this.maxLineBytes) {
        this.buffer = Buffer.alloc(0);
        this.discardingOversizedLine = true;
      }
    }
  }

  private emitStatus(status: UnixSocketClientStatus): void {
    for (const listener of [...this.statusListeners]) {
      try {
        listener(status);
      } catch {
        /* 忽略 */
      }
    }
  }
}
