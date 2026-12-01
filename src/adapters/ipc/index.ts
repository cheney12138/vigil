// ============================================================================
// IPC 适配器出口（Unix Domain Socket NDJSON 双向总线）
// ============================================================================

export { UnixSocketServer, defaultSocketPath } from './unix-socket-server.js';
export type { UnixSocketServerOptions } from './unix-socket-server.js';
export { UnixSocketClient } from './unix-socket-client.js';
export type {
  UnixSocketClientOptions,
  UnixSocketClientStatus,
} from './unix-socket-client.js';
