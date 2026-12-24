// Vitest 全局 IPC 隔离初始化：
// 防止未显式传 socketPath / sendBeacon 的单测或子进程误连宿主机线上 Daemon socket。
if (
  typeof process.env.AGENT_PULSE_SOCKET_PATH !== 'string' ||
  process.env.AGENT_PULSE_SOCKET_PATH.trim().length === 0
) {
  process.env.AGENT_PULSE_SOCKET_PATH =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\agent-pulse-vitest-isolated-${process.pid}`
      : `/tmp/agent-pulse-vitest-isolated-${process.pid}.sock`;
}
