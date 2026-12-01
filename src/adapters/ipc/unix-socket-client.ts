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
const MIN_RECONNECT_INTERVAL_MS = 50;

export type UnixSocketClientStatus = 'connected' | 'disconnected';

export interface UnixSocketClientOptions {
  readonly socketPath?: string;
  /** 连上即发 { type: 'subscribe' }，默认 true。 */
  readonly autoSubscribe?: boolean;
  /** 断线后自动重连（仅针对曾经成功连上过的连接），默认 true。 */
  readonly reconnect?: boolean;
  /** 重连间隔，默认 1500ms。 */
  readonly reconnectIntervalMs?: number;
}

export class UnixSocketClient {
  readonly socketPath: string;

  private readonly autoSubscribe: boolean;
  private readonly reconnectEnabled: boolean;
  private readonly reconnectIntervalMs: number;

  private socket: Socket | null = null;
  private connected = false;
  private closedByUser = false;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private buffer: Buffer = Buffer.alloc(0);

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
    const interval =
      options?.reconnectIntervalMs ?? DEFAULT_RECONNECT_INTERVAL_MS;
    this.reconnectIntervalMs = Math.max(
      MIN_RECONNECT_INTERVAL_MS,
      Number.isFinite(interval) ? interval : DEFAULT_RECONNECT_INTERVAL_MS,
    );
  }

  /**
   * 建立连接（单次尝试）。失败即 reject，由调用方决定是否重试；
   * 已建立连接之后的意外断开由 reconnect 逻辑自愈。
   */
  async connect(): Promise<void> {
    this.closedByUser = false;
    this.clearReconnectTimer();
    await this.openOnce();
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
    this.clearReconnectTimer();

    const wasConnected = this.connected;
    this.connected = false;
    const socket = this.socket;
    this.socket = null;
    this.buffer = Buffer.alloc(0);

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

      let settled = false;

      socket.once('connect', () => {
        settled = true;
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
              `连接 AgentPulse Daemon 失败（${this.socketPath}）：${error.message}`,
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
    const timer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.closedByUser) return;
      void this.openOnce().catch(() => {
        this.scheduleReconnect();
      });
    }, this.reconnectIntervalMs);
    if (typeof timer.unref === 'function') timer.unref();
    this.reconnectTimer = timer;
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer === null) return;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
  }

  private consume(chunk: Buffer): void {
    this.buffer =
      this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);

    for (;;) {
      const newlineIndex = this.buffer.indexOf(0x0a);
      if (newlineIndex === -1) break;

      const lineBuffer = this.buffer.subarray(0, newlineIndex);
      this.buffer = this.buffer.subarray(newlineIndex + 1);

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
