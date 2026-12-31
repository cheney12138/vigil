import { spawnSync } from 'node:child_process';
import { lstatSync, symlinkSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import type { Socket } from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { UnixSocketClient, UnixSocketServer } from '../src/adapters/ipc/index.js';
import type {
  BeaconEvent,
  InteractionRequest,
  InteractionResponse,
  IpcServerHandlers,
  IpcServerMessage,
  LiveSessionSnapshot,
  SessionProjection,
} from '../src/ports/index.js';
import agentPulseBeacon, {
  isDangerousBashCommand,
  socketIsOwnedByUser,
} from '../extensions/pi/agent-pulse-beacon.js';

// ============================================================================
// 测试脚手架：每个用例自建临时 socket 路径，自清 server / client / 文件
// ============================================================================

const tempDirs: string[] = [];
const runningServers: UnixSocketServer[] = [];
const runningClients: UnixSocketClient[] = [];
const rawSockets: Socket[] = [];
const fakeInteractionServers: { close(): Promise<void> }[] = [];

async function tempSocketPath(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'agentpulse-ipc-'));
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
      throw new Error(`等待「${label}」超时（${timeoutMs}ms）`);
    }
    await delay(15);
  }
}

async function startServer(
  socketPath: string,
  handlers: IpcServerHandlers,
  options?: { maxLineBytes?: number },
): Promise<UnixSocketServer> {
  const server = new UnixSocketServer({
    socketPath,
    ...(options?.maxLineBytes !== undefined
      ? { maxLineBytes: options.maxLineBytes }
      : {}),
  });
  runningServers.push(server);
  await server.start(handlers);
  return server;
}

interface RawClient {
  readonly socket: Socket;
  readonly messages: IpcServerMessage[];
  send(payload: unknown): void;
  sendRaw(text: string): void;
}

async function openRawClient(socketPath: string): Promise<RawClient> {
  const socket = createConnection(socketPath);
  rawSockets.push(socket);
  socket.setEncoding('utf8');

  const messages: IpcServerMessage[] = [];
  let buffer = '';

  socket.on('data', (chunk: string) => {
    buffer += chunk;
    let index = buffer.indexOf('\n');
    while (index !== -1) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (line.length > 0) {
        messages.push(JSON.parse(line) as IpcServerMessage);
      }
      index = buffer.indexOf('\n');
    }
  });
  socket.on('error', () => {
    /* 短连接/断开场景属预期 */
  });

  await new Promise<void>((resolve, reject) => {
    socket.once('connect', () => resolve());
    socket.once('error', (error: Error) => reject(error));
  });

  return {
    socket,
    messages,
    send(payload: unknown): void {
      socket.write(`${JSON.stringify(payload)}\n`);
    },
    sendRaw(text: string): void {
      socket.write(text);
    },
  };
}

interface FakeInteractionServer {
  readonly requests: InteractionRequest[];
  close(): Promise<void>;
}

/**
 * 假 Daemon：只实现 interaction_request ↔ interaction_result 这一段 NDJSON 协议，
 * 用来驱动扩展的阻塞式确认分支（无需起真的 AgentPulse Daemon）。
 */
async function startFakeInteractionServer(
  socketPath: string,
  responder: (request: InteractionRequest) => InteractionResponse,
): Promise<FakeInteractionServer> {
  const requests: InteractionRequest[] = [];
  const server = createServer((socket) => {
    socket.setEncoding('utf8');
    let buffer = '';
    socket.on('error', () => {
      /* 客户端提前断开属预期 */
    });
    socket.on('close', () => {
      /* 忽略 */
    });
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      let index = buffer.indexOf('\n');
      while (index !== -1) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        index = buffer.indexOf('\n');
        if (line.length === 0) continue;
        const parsed = JSON.parse(line) as { type?: string; request?: InteractionRequest };
        if (parsed.type !== 'interaction_request' || parsed.request === undefined) continue;
        requests.push(parsed.request);
        const response = responder(parsed.request);
        socket.write(
          `${JSON.stringify({ type: 'interaction_result', response, ts: Date.now() })}\n`,
        );
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const handle = {
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        try {
          server.close(() => resolve());
        } catch {
          resolve();
        }
      }),
  };
  fakeInteractionServers.push(handle);
  return handle;
}

/** 收集扩展注册的事件 handler（模拟 Pi 的 pi.on）。 */
function collectHandlers() {
  const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
  const pi = {
    on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => {
      handlers.set(name, handler);
    },
  };
  agentPulseBeacon(pi);
  return handlers;
}

function permissionCtx(sessionId = 'sess-danger') {
  return {
    sessionManager: {
      getSessionId: () => sessionId,
      getSessionFile: () => `/tmp/${sessionId}.jsonl`,
      getCwd: () => '/work/demo',
    },
  };
}

afterEach(async () => {  for (const client of runningClients.splice(0)) {
    try {
      client.close();
    } catch {
      /* 忽略 */
    }
  }
  for (const socket of rawSockets.splice(0)) {
    try {
      socket.destroy();
    } catch {
      /* 忽略 */
    }
  }
  for (const server of fakeInteractionServers.splice(0)) {
    try {
      await server.close();
    } catch {
      /* 忽略 */
    }
  }
  for (const server of runningServers.splice(0)) {
    try {
      await server.stop();
    } catch {
      /* 忽略 */
    }
  }
  delete process.env.AGENT_PULSE_SOCKET_PATH;
  delete process.env.PI_SUBAGENT_PARENT_SESSION;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir === undefined) continue;
    await rm(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// Fixtures
// ============================================================================

function makeProjection(sessionId: string): SessionProjection {
  return {
    sessionId,
    agentType: 'pi',
    cwd: '/tmp/demo',
    lifecycleState: 'thinking',
    health: 'healthy',
    currentTurnPrompt: '实现 IPC 总线',
    episodes: [],
    alerts: [],
    annotations: [],
    summary: {
      totalTurns: 1,
      totalFacts: 4,
      totalActions: 2,
      totalMutations: 0,
      totalVerifies: 0,
      verifyPassCount: 0,
      verifyFailCount: 0,
      probeCount: 0,
      errorCount: 0,
      compactionCount: 0,
      uniqueTouchedFiles: [],
      durationMs: 1200,
      unverifiedMutationsRemaining: 0,
    },
    pendingL2Triggers: [],
  };
}

function makeSnapshot(sessionId: string): LiveSessionSnapshot {
  return {
    sessionId,
    agentType: 'pi',
    cwd: '/tmp/demo',
    projectName: 'demo',
    isActive: true,
    lastActivityAt: Date.now(),
    liveState: 'thinking',
    headline: `会话 ${sessionId} 正在思考`,
    projection: makeProjection(sessionId),
  };
}

function handlersWith(
  sessions: readonly LiveSessionSnapshot[],
  received?: { beacons: BeaconEvent[]; diagnoses: { sessionId: string; episodeId?: string }[] },
): IpcServerHandlers {
  return {
    getSnapshot: () => sessions,
    onBeacon: (event) => {
      received?.beacons.push(event);
    },
    ...(received !== undefined
      ? {
          onRequestDiagnose: async (sessionId: string, episodeId?: string) => {
            received.diagnoses.push(
              episodeId === undefined ? { sessionId } : { sessionId, episodeId },
            );
          },
        }
      : {}),
  };
}

function makeBeacon(sessionId = 'sess-live'): BeaconEvent {
  return {
    kind: 'tool_start',
    agentType: 'pi',
    sessionId,
    ts: Date.now(),
    toolName: 'bash',
    toolCallId: 'call-1',
    commandSnippet: 'npm test',
  };
}

// ============================================================================
// 1. 服务端启动：socket 文件、0o600 权限、订阅即快照
// ============================================================================

describe('UnixSocketServer 启动与订阅', () => {
  it('socket 文件以 0o600 创建，subscribe 立即收到快照', async () => {
    const socketPath = await tempSocketPath();
    const server = await startServer(socketPath, handlersWith([makeSnapshot('s-1')]));

    const stats = lstatSync(socketPath);
    expect(stats.isSocket()).toBe(true);
    expect(stats.mode & 0o777).toBe(0o600);
    expect(server.socketPath).toBe(socketPath);

    const client = await openRawClient(socketPath);
    client.send({ type: 'subscribe' });

    const snapshot = await waitFor(
      () => client.messages.find((message) => message.type === 'snapshot'),
      '订阅快照',
    );
    expect(snapshot.type).toBe('snapshot');
    if (snapshot.type !== 'snapshot') throw new Error('unreachable');
    expect(snapshot.sessions.map((session) => session.sessionId)).toEqual(['s-1']);
    expect(server.getSubscriberCount()).toBe(1);
  });

  it('get_snapshot 与 ping 立即应答', async () => {
    const socketPath = await tempSocketPath();
    const server = await startServer(socketPath, handlersWith([makeSnapshot('s-1')]));

    const client = await openRawClient(socketPath);
    client.send({ type: 'get_snapshot' });
    client.send({ type: 'ping', ts: 1 });

    const snapshot = await waitFor(
      () => client.messages.find((message) => message.type === 'snapshot'),
      'get_snapshot 快照',
    );
    expect(snapshot.type).toBe('snapshot');

    const pong = await waitFor(
      () => client.messages.find((message) => message.type === 'pong'),
      'pong',
    );
    expect(pong.type).toBe('pong');
    // 只 get_snapshot / ping 的客户端不计入订阅者
    expect(server.getSubscriberCount()).toBe(0);
  });

  it('已有实例占用时拒绝二次启动，且普通文件残留可被清理', async () => {
    const socketPath = await tempSocketPath();
    await startServer(socketPath, handlersWith([]));

    const second = new UnixSocketServer({ socketPath });
    await expect(second.start(handlersWith([]))).rejects.toThrow(/已被占用/);
    await second.stop();

    const staleFileDir = await mkdtemp(path.join(os.tmpdir(), 'agentpulse-ipc-'));
    tempDirs.push(staleFileDir);
    const stalePath = path.join(staleFileDir, 'stale.sock');
    await writeFile(stalePath, 'leftover', 'utf8');
    const recovered = await startServer(stalePath, handlersWith([makeSnapshot('s-9')]));
    expect(recovered.socketPath).toBe(stalePath);
    expect(lstatSync(stalePath).isSocket()).toBe(true);
  });

  it('陈旧死 socket 文件（无监听进程）被安全清理后可重新 listen', async () => {
    const socketPath = await tempSocketPath();
    const child = spawnSync(
      process.execPath,
      [
        '-e',
        [
          "const net = require('node:net');",
          'const server = net.createServer();',
          'server.listen(process.argv[1], () => process.kill(process.pid, "SIGKILL"));',
        ].join('\n'),
        socketPath,
      ],
      { encoding: 'utf8' },
    );
    // 子进程被 SIGKILL：socket 文件残留但无监听者
    expect(child.signal).toBe('SIGKILL');
    expect(lstatSync(socketPath).isSocket()).toBe(true);

    const server = await startServer(socketPath, handlersWith([makeSnapshot('s-stale')]));
    expect(server.socketPath).toBe(socketPath);

    const client = await openRawClient(socketPath);
    client.send({ type: 'ping' });
    await waitFor(
      () => client.messages.find((message) => message.type === 'pong'),
      '陈旧 socket 清理后仍可通信',
    );
  });
});

// ============================================================================
// 2. 广播与多订阅者
// ============================================================================

describe('UnixSocketServer 广播', () => {
  it('多个订阅者都收到广播，未订阅连接收不到', async () => {
    const socketPath = await tempSocketPath();
    const server = await startServer(socketPath, handlersWith([makeSnapshot('s-1')]));

    const first = await openRawClient(socketPath);
    const second = await openRawClient(socketPath);
    const lurking = await openRawClient(socketPath);

    first.send({ type: 'subscribe' });
    second.send({ type: 'subscribe' });

    await waitFor(() => server.getSubscriberCount() === 2, '两个订阅者');

    server.broadcast({
      type: 'session_update',
      session: makeSnapshot('s-1'),
      ts: Date.now(),
    });
    server.broadcast({ type: 'session_removed', sessionId: 's-2', ts: Date.now() });

    const firstUpdate = await waitFor(
      () => first.messages.find((message) => message.type === 'session_update'),
      '订阅者 1 收到 session_update',
    );
    expect(firstUpdate.type).toBe('session_update');
    await waitFor(
      () => second.messages.find((message) => message.type === 'session_removed'),
      '订阅者 2 收到 session_removed',
    );
    expect(
      first.messages.filter((message) => message.type === 'session_removed'),
    ).toHaveLength(1);
    expect(
      lurking.messages.filter((message) => message.type === 'session_update'),
    ).toHaveLength(0);
  });

  it('订阅者断开后自动移出，广播不抛异常', async () => {
    const socketPath = await tempSocketPath();
    const server = await startServer(socketPath, handlersWith([]));

    const subscriber = await openRawClient(socketPath);
    subscriber.send({ type: 'subscribe' });
    await waitFor(() => server.getSubscriberCount() === 1, '订阅者就位');

    subscriber.socket.destroy();
    await waitFor(() => server.getSubscriberCount() === 0, '订阅者被移除');

    expect(() => {
      server.broadcast({ type: 'session_removed', sessionId: 's-1', ts: Date.now() });
    }).not.toThrow();
  });
});

// ============================================================================
// 3. NDJSON 拆包：粘包 / 分片 / 坏 JSON / 超长行
// ============================================================================

describe('NDJSON 行拆包', () => {
  it('粘包（一次写入多行）全部被处理', async () => {
    const socketPath = await tempSocketPath();
    await startServer(socketPath, handlersWith([]));

    const client = await openRawClient(socketPath);
    client.sendRaw('{"type":"ping"}\n{"type":"ping","ts":1}\n{"type":"ping"}\n');

    await waitFor(
      () => client.messages.filter((message) => message.type === 'pong').length === 3,
      '三个 pong',
    );
  });

  it('分片（一条消息拆成多块写入）被正确重组', async () => {
    const socketPath = await tempSocketPath();
    const server = await startServer(socketPath, handlersWith([]));

    const client = await openRawClient(socketPath);
    const payload = `${JSON.stringify({ type: 'subscribe' })}\n`;
    for (const char of payload) {
      client.sendRaw(char);
      await delay(1);
    }

    await waitFor(
      () => client.messages.find((message) => message.type === 'snapshot'),
      '分片后仍能解出快照',
    );
    expect(server.getSubscriberCount()).toBe(1);
  });

  it('replySnapshot 不在 snapshot 中重复携带 assetCandidates，而是由紧随的 asset_candidates_update 下发', async () => {
    const socketPath = await tempSocketPath();
    const fakeCandidate = {
      id: 'cand-1',
      kind: 'rule' as const,
      scope: 'global' as const,
      title: '禁止 force push',
      summary: '避免覆写远端历史',
      rationale: '安全红线',
      evidenceCount: 2,
      confidence: 0.9,
      status: 'pending' as const,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      source: 'smartflow' as const,
    };
    await startServer(socketPath, {
      ...handlersWith([makeSnapshot('s-1')]),
      getAssetCandidates: () => [fakeCandidate as unknown as never],
    });

    const client = await openRawClient(socketPath);
    client.send({ type: 'subscribe' });

    const snap = await waitFor(
      () =>
        client.messages.find(
          (message): message is Extract<IpcServerMessage, { type: 'snapshot' }> =>
            message.type === 'snapshot',
        ),
      'snapshot',
    );
    expect((snap as { assetCandidates?: unknown }).assetCandidates).toBeUndefined();

    const update = await waitFor(
      () =>
        client.messages.find(
          (message): message is Extract<IpcServerMessage, { type: 'asset_candidates_update' }> =>
            message.type === 'asset_candidates_update',
        ),
      'asset_candidates_update',
    );
    expect(update.assetCandidates).toHaveLength(1);
  });

  it('坏 JSON 返回 error 且服务端继续工作', async () => {
    const socketPath = await tempSocketPath();
    await startServer(socketPath, handlersWith([]));

    const client = await openRawClient(socketPath);
    client.sendRaw('this-is-not-json\n');

    await waitFor(
      () => client.messages.find((message) => message.type === 'error'),
      'error 回执',
    );

    client.send({ type: 'ping' });
    await waitFor(
      () => client.messages.find((message) => message.type === 'pong'),
      '坏 JSON 之后仍能 ping/pong',
    );
  });

  it('超长行触发断连保护，不影响其他连接', async () => {
    const socketPath = await tempSocketPath();
    await startServer(socketPath, handlersWith([]), { maxLineBytes: 64 });

    const good = await openRawClient(socketPath);
    good.send({ type: 'ping' });
    await waitFor(
      () => good.messages.find((message) => message.type === 'pong'),
      '正常连接可用',
    );

    const flood = await openRawClient(socketPath);
    let closed = false;
    flood.socket.on('close', () => {
      closed = true;
    });
    flood.sendRaw('x'.repeat(200));

    const error = await waitFor(
      () => flood.messages.find((message) => message.type === 'error'),
      '超长行 error',
    );
    if (error.type !== 'error') throw new Error('unreachable');
    expect(error.message).toContain('超过上限');
    await waitFor(() => closed, '超长行连接被断开');

    good.send({ type: 'ping' });
    await waitFor(
      () => good.messages.filter((message) => message.type === 'pong').length === 2,
      '其他连接不受影响',
    );
  });
});

// ============================================================================
// 4. beacon / request_diagnose 路由（含短连接 EPIPE 容错）
// ============================================================================

describe('beacon 与 request_diagnose 路由', () => {
  it('beacon 事件进入 handlers.onBeacon 并回 ack', async () => {
    const socketPath = await tempSocketPath();
    const received = { beacons: [] as BeaconEvent[], diagnoses: [] as { sessionId: string; episodeId?: string }[] };
    await startServer(socketPath, handlersWith([], received));

    const client = await openRawClient(socketPath);
    client.send({ type: 'beacon', event: makeBeacon('sess-1') });

    const ack = await waitFor(
      () => client.messages.find((message) => message.type === 'ack'),
      'beacon ack',
    );
    if (ack.type !== 'ack') throw new Error('unreachable');
    expect(ack.ok).toBe(true);
    expect(ack.requestType).toBe('beacon');
    expect(received.beacons.map((event) => event.sessionId)).toEqual(['sess-1']);
  });

  it('beacon 缺少必要字段时返回 error 而非崩溃', async () => {
    const socketPath = await tempSocketPath();
    const received = { beacons: [] as BeaconEvent[], diagnoses: [] as { sessionId: string; episodeId?: string }[] };
    await startServer(socketPath, handlersWith([], received));

    const client = await openRawClient(socketPath);
    client.send({ type: 'beacon', event: { kind: 'tool_start' } });

    const error = await waitFor(
      () => client.messages.find((message) => message.type === 'error'),
      'beacon 字段校验 error',
    );
    if (error.type !== 'error') throw new Error('unreachable');
    expect(error.message).toContain('beacon');
    expect(received.beacons).toHaveLength(0);
  });

  it('短连接发完 beacon 立即关闭不产生未捕获异常', async () => {
    const socketPath = await tempSocketPath();
    const received = { beacons: [] as BeaconEvent[], diagnoses: [] as { sessionId: string; episodeId?: string }[] };
    const server = await startServer(socketPath, handlersWith([], received));

    const uncaught: unknown[] = [];
    const onUncaught = (error: unknown): void => {
      uncaught.push(error);
    };
    process.on('uncaughtException', onUncaught);

    try {
      for (let index = 0; index < 3; index += 1) {
        const socket = createConnection(socketPath);
        rawSockets.push(socket);
        socket.on('error', () => {
          /* 客户端侧 EPIPE 属预期 */
        });
        await new Promise<void>((resolve, reject) => {
          socket.once('connect', () => resolve());
          socket.once('error', (error: Error) => reject(error));
        });
        socket.write(
          `${JSON.stringify({ type: 'beacon', event: makeBeacon(`sess-short-${index}`) })}\n`,
        );
        // 立即断开：服务端 ack 写回已关闭 socket 会触发 EPIPE，必须被吞掉
        socket.destroy();
      }

      await waitFor(() => received.beacons.length === 3, '三次短连接 beacon 全部到达');
      expect(received.beacons.map((event) => event.sessionId)).toEqual([
        'sess-short-0',
        'sess-short-1',
        'sess-short-2',
      ]);

      const survivor = await openRawClient(socketPath);
      survivor.send({ type: 'ping' });
      await waitFor(
        () => survivor.messages.find((message) => message.type === 'pong'),
        '短连接风暴后服务端仍健康',
      );
      expect(server.getSubscriberCount()).toBe(0);
      expect(uncaught).toEqual([]);
    } finally {
      process.removeListener('uncaughtException', onUncaught);
    }
  });

  it('request_diagnose 路由到 handlers 并回 ack', async () => {
    const socketPath = await tempSocketPath();
    const received = { beacons: [] as BeaconEvent[], diagnoses: [] as { sessionId: string; episodeId?: string }[] };
    await startServer(socketPath, handlersWith([], received));

    const client = await openRawClient(socketPath);
    client.send({
      type: 'request_diagnose',
      sessionId: 'sess-42',
      episodeId: 'episode-7',
    });

    const ack = await waitFor(
      () => client.messages.find((message) => message.type === 'ack'),
      '诊断 ack',
    );
    if (ack.type !== 'ack') throw new Error('unreachable');
    expect(ack.requestType).toBe('request_diagnose');
    expect(ack.ok).toBe(true);
    expect(received.diagnoses).toEqual([
      { sessionId: 'sess-42', episodeId: 'episode-7' },
    ]);
  });

  it('request_diagnose 失败时回 ok=false ack', async () => {
    const socketPath = await tempSocketPath();
    await startServer(socketPath, {
      getSnapshot: () => [],
      onBeacon: () => {
        /* noop */
      },
      onRequestDiagnose: async () => {
        throw new Error('模型不可用');
      },
    });

    const client = await openRawClient(socketPath);
    client.send({ type: 'request_diagnose', sessionId: 'sess-42' });

    const ack = await waitFor(
      () => client.messages.find((message) => message.type === 'ack'),
      '失败 ack',
    );
    if (ack.type !== 'ack') throw new Error('unreachable');
    expect(ack.ok).toBe(false);
    expect(ack.detail).toContain('模型不可用');
  });

  it('stop() 关闭所有连接并清理 socket 文件', async () => {
    const socketPath = await tempSocketPath();
    const server = await startServer(socketPath, handlersWith([]));

    const client = await openRawClient(socketPath);
    client.send({ type: 'subscribe' });
    await waitFor(() => server.getSubscriberCount() === 1, '订阅者就位');

    await server.stop();
    expect(server.getSubscriberCount()).toBe(0);
    expect(() => lstatSync(socketPath)).toThrow();
  });
});

// ============================================================================
// 5. UnixSocketClient：订阅、发送、断线重连
// ============================================================================

describe('UnixSocketClient', () => {
  it('连接即自动订阅，收到快照与广播', async () => {
    const socketPath = await tempSocketPath();
    const server = await startServer(socketPath, handlersWith([makeSnapshot('s-1')]));

    const client = new UnixSocketClient({ socketPath });
    runningClients.push(client);

    const statuses: string[] = [];
    client.onStatus((status) => statuses.push(status));
    const messages: IpcServerMessage[] = [];
    client.onMessage((message) => messages.push(message));

    await client.connect();
    expect(client.socketPath).toBe(socketPath);
    expect(statuses).toEqual(['connected']);

    await waitFor(
      () => messages.find((message) => message.type === 'snapshot'),
      '自动订阅快照',
    );
    await waitFor(() => server.getSubscriberCount() === 1, '客户端成为订阅者');

    server.broadcast({
      type: 'session_update',
      session: makeSnapshot('s-1'),
      ts: Date.now(),
    });
    await waitFor(
      () => messages.find((message) => message.type === 'session_update'),
      '客户端收到广播',
    );
  });

  it('send() 在未连接时返回 false，连接后返回 true', async () => {
    const socketPath = await tempSocketPath();
    await startServer(socketPath, handlersWith([]));

    const client = new UnixSocketClient({ socketPath, autoSubscribe: false });
    runningClients.push(client);

    expect(client.send({ type: 'ping' })).toBe(false);
    await client.connect();
    expect(client.send({ type: 'ping' })).toBe(true);

    const messages: IpcServerMessage[] = [];
    client.onMessage((message) => messages.push(message));
    client.send({ type: 'ping' });
    await waitFor(
      () => messages.find((message) => message.type === 'pong'),
      '客户端收到 pong',
    );

    client.close();
    expect(client.send({ type: 'ping' })).toBe(false);
  });

  it('Daemon 重启后客户端自动重连并重新订阅', async () => {
    const socketPath = await tempSocketPath();
    const first = await startServer(socketPath, handlersWith([makeSnapshot('s-1')]));

    const client = new UnixSocketClient({
      socketPath,
      reconnectIntervalMs: 80,
    });
    runningClients.push(client);

    const statuses: string[] = [];
    client.onStatus((status) => statuses.push(status));
    const messages: IpcServerMessage[] = [];
    client.onMessage((message) => messages.push(message));

    await client.connect();
    await waitFor(
      () => messages.find((message) => message.type === 'snapshot'),
      '首次快照',
    );

    await first.stop();
    await waitFor(
      () => statuses.filter((status) => status === 'disconnected').length === 1,
      '断开通知',
    );

    const second = await startServer(socketPath, handlersWith([makeSnapshot('s-2')]));
    await waitFor(
      () => statuses.filter((status) => status === 'connected').length === 2,
      '自动重连成功',
      6000,
    );
    await waitFor(
      () => messages.filter((message) => message.type === 'snapshot').length === 2,
      '重连后重新订阅',
      6000,
    );
    await waitFor(() => second.getSubscriberCount() === 1, '重连后仍是订阅者', 6000);
  });

  it('connect() 在 Daemon 未启动时 reject', async () => {
    const socketPath = await tempSocketPath();
    const client = new UnixSocketClient({ socketPath, reconnect: false });
    runningClients.push(client);
    await expect(client.connect()).rejects.toThrow(/连接 Vigil Daemon 失败/);
  });
});

// ============================================================================
// 6. Pi 心跳扩展：socket 归属校验 + 事件发射
// ============================================================================

describe('agent-pulse-beacon 扩展', () => {
  it('socketIsOwnedByUser 只认可当前 uid 的真实 socket', async () => {
    const socketPath = await tempSocketPath();
    await startServer(socketPath, handlersWith([]));

    const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
    expect(socketIsOwnedByUser(socketPath)).toBe(true);
    expect(socketIsOwnedByUser(socketPath, lstatSync, uid)).toBe(true);
    expect(socketIsOwnedByUser(socketPath, lstatSync, uid + 1)).toBe(false);
    expect(socketIsOwnedByUser(path.join(path.dirname(socketPath), 'nope.sock'))).toBe(false);

    // 符号链接劫持：lstat 不跟随，直接判否
    const linkPath = path.join(path.dirname(socketPath), 'link.sock');
    symlinkSync(socketPath, linkPath);
    expect(socketIsOwnedByUser(linkPath)).toBe(false);

    // 普通文件不是 socket
    const filePath = path.join(path.dirname(socketPath), 'plain.sock');
    await writeFile(filePath, 'x', 'utf8');
    expect(socketIsOwnedByUser(filePath)).toBe(false);

    // 注入自定义 lstat：确认实现走的是传入的 lstat（不跟随符号链接语义）
    const probed: string[] = [];
    const result = socketIsOwnedByUser(
      '/custom/path.sock',
      (target: string) => {
        probed.push(target);
        return { uid, isSocket: () => true, isSymbolicLink: () => false };
      },
      uid,
    );
    expect(result).toBe(true);
    expect(probed).toEqual(['/custom/path.sock']);
  });

  it('Daemon 未运行或 socket 不存在时完全静默', async () => {
    process.env.AGENT_PULSE_SOCKET_PATH = path.join(
      os.tmpdir(),
      `agentpulse-missing-${process.pid}.sock`,
    );
    const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
    const pi = {
      on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => {
        handlers.set(name, handler);
      },
    };
    agentPulseBeacon(pi);
    expect([...handlers.keys()]).toEqual([
      'session_start',
      'agent_start',
      'input',
      'cache_warming_decision',
      'before_agent_start',
      'tool_execution_start',
      'tool_execution_update',
      'tool_execution_end',
      'tool_call',
      'ui_prompt_start',
      'ui_prompt_end',
      'session_before_compact',
      'session_compact',
      'agent_end',
      'agent_settled',
      'session_shutdown',
    ]);

    const ctx = {
      sessionManager: {
        getSessionId: () => 'sess-quiet',
        getSessionFile: () => '/tmp/sess-quiet.jsonl',
        getCwd: () => '/work/quiet',
      },
    };
    for (const [name, handler] of handlers.entries()) {
      const result = await Promise.resolve(
        handler({ toolName: 'bash', args: { command: 'ls' } }, ctx),
      );
      if (name === 'cache_warming_decision') {
        expect(result).toEqual({ action: 'stop' });
      } else {
        expect(result).toBeUndefined();
      }
    }
    await delay(120);
  });

  it('模拟 Pi 生命周期事件后 Daemon 收到带上下文字段的 beacon', async () => {
    const socketPath = await tempSocketPath();
    process.env.AGENT_PULSE_SOCKET_PATH = socketPath;
    process.env.PI_SUBAGENT_PARENT_SESSION = 'parent-sess-9';

    const received = { beacons: [] as BeaconEvent[], diagnoses: [] as { sessionId: string; episodeId?: string }[] };
    await startServer(socketPath, handlersWith([], received));

    const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
    const pi = {
      on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => {
        handlers.set(name, handler);
      },
    };
    agentPulseBeacon(pi);

    const ctx = {
      sessionManager: {
        getSessionId: () => 'sess-42',
        getSessionFile: () => '/tmp/sess-42.jsonl',
        getCwd: () => '/work/demo',
      },
    };

    const longCommand = `grep -r ${'needle '.repeat(80)}--include='*.ts' .`;
    const emit = async (
      name: string,
      event: unknown,
    ): Promise<void> => {
      const handler = handlers.get(name);
      if (handler === undefined) throw new Error(`扩展未注册事件 ${name}`);
      await handler(event, ctx);
    };

    await emit('session_start', { reason: 'startup' });
    await emit('before_agent_start', { prompt: '帮我加一个 socket 服务端' });
    await emit('tool_execution_start', {
      toolName: 'bash',
      toolCallId: 'call-1',
      args: { command: longCommand },
    });
    await emit('tool_execution_start', {
      toolName: 'read',
      toolCallId: 'call-2',
      args: { path: '/work/demo/src/app/cli.ts' },
    });
    await emit('tool_execution_end', {
      toolName: 'bash',
      toolCallId: 'call-1',
      isError: true,
      args: { command: 'npm test' },
    });
    await emit('ui_prompt_start', { kind: 'confirm', title: '允许执行 rm -rf 吗' });
    await emit('ui_prompt_end', {});
    await emit('session_before_compact', { reason: 'threshold' });
    await emit('session_compact', {});
    await emit('agent_settled', { aborted: false });
    await emit('session_shutdown', { reason: 'quit' });

    await waitFor(() => received.beacons.length === 11, '11 条 beacon 全部到达', 6000);

    const kinds = received.beacons.map((event) => event.kind);
    expect(kinds).toEqual([
      'session_start',
      'user_prompt_submit',
      'tool_start',
      'tool_start',
      'tool_end',
      'ui_prompt_start',
      'ui_prompt_end',
      'compact_start',
      'compact_end',
      'agent_settled',
      'session_end',
    ]);

    const [sessionStart] = received.beacons;
    if (sessionStart === undefined) throw new Error('unreachable');
    expect(sessionStart.sessionId).toBe('sess-42');
    expect(sessionStart.sessionPath).toBe('/tmp/sess-42.jsonl');
    expect(sessionStart.cwd).toBe('/work/demo');
    expect(sessionStart.parentSessionId).toBe('parent-sess-9');
    expect(sessionStart.agentType).toBe('pi');
    expect(sessionStart.stopReason).toBe('startup');

    const promptBeacon = received.beacons[1];
    if (promptBeacon === undefined) throw new Error('unreachable');
    expect(promptBeacon.promptMessage).toBe('帮我加一个 socket 服务端');

    const bashStart = received.beacons[2];
    if (bashStart === undefined) throw new Error('unreachable');
    expect(bashStart.toolName).toBe('bash');
    expect(bashStart.toolCallId).toBe('call-1');
    // 摘要截断到 ≤512 字符，既保留复合命令又绝不把整条超长命令落盘
    expect(bashStart.commandSnippet).toBeDefined();
    expect((bashStart.commandSnippet ?? '').length).toBeLessThanOrEqual(512);

    const readStart = received.beacons[3];
    if (readStart === undefined) throw new Error('unreachable');
    expect(readStart.targetPath).toBe('/work/demo/src/app/cli.ts');

    const bashEnd = received.beacons[4];
    if (bashEnd === undefined) throw new Error('unreachable');
    expect(bashEnd.isError).toBe(true);

    const settled = received.beacons[9];
    if (settled === undefined) throw new Error('unreachable');
    expect(settled.stopReason).toBe('settled');

    const shutdown = received.beacons[10];
    if (shutdown === undefined) throw new Error('unreachable');
    expect(shutdown.stopReason).toBe('quit');
  });

  it('ctx 缺失或 getter 抛错时仍发得出事件、不抛异常', async () => {
    const socketPath = await tempSocketPath();
    process.env.AGENT_PULSE_SOCKET_PATH = socketPath;

    const received = { beacons: [] as BeaconEvent[], diagnoses: [] as { sessionId: string; episodeId?: string }[] };
    await startServer(socketPath, handlersWith([], received));

    const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
    const pi = {
      on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => {
        handlers.set(name, handler);
      },
    };
    agentPulseBeacon(pi);

    const brokenCtx = {
      sessionManager: {
        getSessionId: () => {
          throw new Error('session 正在切换');
        },
        getSessionFile: () => undefined,
        getCwd: () => {
          throw new Error('cwd 不可读');
        },
      },
    };

    const startHandler = handlers.get('session_start');
    if (startHandler === undefined) throw new Error('扩展未注册 session_start');
    await expect(Promise.resolve(startHandler({ reason: 'resume' }, brokenCtx))).resolves.toBeUndefined();

    await waitFor(() => received.beacons.length === 1, '降级 beacon 到达');
    const [beacon] = received.beacons;
    if (beacon === undefined) throw new Error('unreachable');
    expect(beacon.sessionId).toBe('unknown');
    expect(typeof beacon.ts).toBe('number');

    // 完全无 ctx 也不炸
    const toolHandler = handlers.get('tool_execution_start');
    if (toolHandler === undefined) throw new Error('扩展未注册 tool_execution_start');
    await expect(
      Promise.resolve(toolHandler({ toolName: 'bash', toolCallId: 'c-9', args: {} }, undefined)),
    ).resolves.toBeUndefined();
    await waitFor(() => received.beacons.length === 2, '无 ctx beacon 到达');
  });

  it('非 Pi 环境（无 on 方法）直接安全返回', async () => {
    expect(() => agentPulseBeacon({})).not.toThrow();
    expect(() => agentPulseBeacon(undefined)).not.toThrow();
  });
});

// ============================================================================
// 7. v0.9：Pi 高危 bash 命令的阻塞式确认（allow / deny / fallback）
// ============================================================================

describe('agent-pulse-beacon 高危 bash 拦截', () => {
  const prevGuardEnv = process.env.VIGIL_DANGEROUS_COMMAND_GUARD;
  beforeEach(() => {
    process.env.VIGIL_DANGEROUS_COMMAND_GUARD = '1';
  });
  afterEach(() => {
    if (prevGuardEnv === undefined) {
      delete process.env.VIGIL_DANGEROUS_COMMAND_GUARD;
    } else {
      process.env.VIGIL_DANGEROUS_COMMAND_GUARD = prevGuardEnv;
    }
  });

  const DANGEROUS = [
    'rm -rf ./src',
    'rm -rf /',
    'rm -rf .',
    'rm -rf .git',
    'rm -rf ..',
    'sudo rm /etc/hosts',
    'chmod 777 ./run.sh',
    'git push --force origin main',
    'git push -f origin main',
    'git reset --hard HEAD~3',
  ];
  const SAFE = [
    'rm -rf /tmp/build',
    'rm -rf ./dist',
    'rm -rf ./build',
    'rm -fr ./node_modules',
    'rm --recursive dist',
    'rm -rf lane_resp.json',
    'T=$(mktemp -d)/tok.txt && echo ok > "$T" && rm -rf "$(dirname "$T")"',
    'npm test',
    'npm run typecheck',
    'git status',
    'git push origin feature/x',
    'hc run 3',
    'python3 -m pytest -q',
    'ls -la',
  ];

  it('isDangerousBashCommand 精确命中高危命令且不误伤日常命令', () => {
    for (const command of DANGEROUS) {
      expect(isDangerousBashCommand(command)).toBe(true);
    }
    for (const command of SAFE) {
      expect(isDangerousBashCommand(command)).toBe(false);
    }
    expect(isDangerousBashCommand('')).toBe(false);
  });

  it('灵动岛 allow：放行返回 undefined 并记录被批准的 toolCallId', async () => {
    const socketPath = await tempSocketPath();
    process.env.AGENT_PULSE_SOCKET_PATH = socketPath;
    const fake = await startFakeInteractionServer(socketPath, (request) => ({
      requestId: request.requestId,
      action: 'allow',
    }));

    const handlers = collectHandlers();
    const handler = handlers.get('tool_call');
    if (handler === undefined) throw new Error('扩展未注册 tool_call');

    const result = await handler(
      { toolName: 'bash', toolCallId: 'call-danger-1', input: { command: 'rm -rf ./src' } },
      permissionCtx(),
    );
    expect(result).toBeUndefined();

    expect(fake.requests).toHaveLength(1);
    const [request] = fake.requests;
    if (request === undefined) throw new Error('unreachable');
    expect(request.kind).toBe('permission');
    expect(request.agentType).toBe('pi');
    expect(request.toolName).toBe('bash');
    expect(request.command).toBe('rm -rf ./src');
    expect(request.sessionId).toBe('sess-danger');
    expect(request.expiresAt).toBe(0);
    expect(typeof request.requestId).toBe('string');

    const allowed = (globalThis as { __agentPulseAllowedToolCalls?: Set<string> })
      .__agentPulseAllowedToolCalls;
    expect(allowed?.has('call-danger-1')).toBe(true);
    delete (globalThis as { __agentPulseAllowedToolCalls?: Set<string> })
      .__agentPulseAllowedToolCalls;
  });

  it('灵动岛 deny：返回 block + reason（优先用户自定义理由）', async () => {
    const socketPath = await tempSocketPath();
    process.env.AGENT_PULSE_SOCKET_PATH = socketPath;
    await startFakeInteractionServer(socketPath, (request) => ({
      requestId: request.requestId,
      action: 'deny',
      reason: '这条命令会删掉构建产物，先手动确认',
    }));

    const handlers = collectHandlers();
    const handler = handlers.get('tool_call');
    if (handler === undefined) throw new Error('扩展未注册 tool_call');

    await expect(
      Promise.resolve(
        handler(
          { toolName: 'bash', toolCallId: 'call-danger-2', input: { command: 'git reset --hard' } },
          permissionCtx(),
        ),
      ),
    ).resolves.toEqual({ block: true, reason: '这条命令会删掉构建产物，先手动确认' });
  });

  it('deny 未给理由时回退默认中文文案', async () => {
    const socketPath = await tempSocketPath();
    process.env.AGENT_PULSE_SOCKET_PATH = socketPath;
    await startFakeInteractionServer(socketPath, (request) => ({
      requestId: request.requestId,
      action: 'deny',
    }));

    const handlers = collectHandlers();
    const handler = handlers.get('tool_call');
    if (handler === undefined) throw new Error('扩展未注册 tool_call');

    await expect(
      Promise.resolve(
        handler(
          { toolName: 'bash', toolCallId: 'call-danger-3', input: { command: 'sudo reboot' } },
          permissionCtx(),
        ),
      ),
    ).resolves.toEqual({ block: true, reason: '用户在 Vigil 灵动岛拒绝了该命令执行' });
  });

  it('灵动岛 fallback_native：静默放行，不阻塞 Pi', async () => {
    const socketPath = await tempSocketPath();
    process.env.AGENT_PULSE_SOCKET_PATH = socketPath;
    await startFakeInteractionServer(socketPath, (request) => ({
      requestId: request.requestId,
      action: 'fallback_native',
    }));

    const handlers = collectHandlers();
    const handler = handlers.get('tool_call');
    if (handler === undefined) throw new Error('扩展未注册 tool_call');

    await expect(
      Promise.resolve(
        handler(
          { toolName: 'bash', toolCallId: 'call-danger-4', input: { command: 'chmod 777 ./x.sh' } },
          permissionCtx(),
        ),
      ),
    ).resolves.toBeUndefined();
  });

  it('Daemon 未运行（socket 不存在）时高危命令也秒退回原生流程', async () => {
    process.env.AGENT_PULSE_SOCKET_PATH = path.join(
      os.tmpdir(),
      `agentpulse-missing-danger-${process.pid}.sock`,
    );
    const handlers = collectHandlers();
    const handler = handlers.get('tool_call');
    if (handler === undefined) throw new Error('扩展未注册 tool_call');

    const startedAt = Date.now();
    await expect(
      Promise.resolve(
        handler(
          { toolName: 'bash', toolCallId: 'call-danger-5', input: { command: 'rm -rf /' } },
          permissionCtx(),
        ),
      ),
    ).resolves.toBeUndefined();
    expect(Date.now() - startedAt).toBeLessThan(2000);
  });

  it('非高危命令立即放行：同步返回且不发起任何 interaction 请求', async () => {
    const socketPath = await tempSocketPath();
    process.env.AGENT_PULSE_SOCKET_PATH = socketPath;
    const fake = await startFakeInteractionServer(socketPath, (request) => ({
      requestId: request.requestId,
      action: 'deny',
    }));

    const handlers = collectHandlers();
    const handler = handlers.get('tool_call');
    if (handler === undefined) throw new Error('扩展未注册 tool_call');

    const results = await Promise.all([
      Promise.resolve(handler({ toolName: 'bash', toolCallId: 'c-1', input: { command: 'npm test' } }, permissionCtx())),
      Promise.resolve(handler({ toolName: 'bash', toolCallId: 'c-2', input: { command: 'git status' } }, permissionCtx())),
      Promise.resolve(handler({ toolName: 'read', toolCallId: 'c-3', input: { path: '/work/demo/a.ts' } }, permissionCtx())),
      Promise.resolve(handler({ toolName: 'bash', toolCallId: 'c-4' }, permissionCtx())),
    ]);
    expect(results).toEqual([undefined, undefined, undefined, undefined]);
    expect(fake.requests).toHaveLength(0);
  });

  it('normalizes beacon compaction audit fields and validates auto_compact_audit_get params', async () => {
    const socketPath = await tempSocketPath();
    const received = {
      beacons: [] as BeaconEvent[],
      diagnoses: [] as { sessionId: string; episodeId?: string }[],
    };
    const server = await startServer(socketPath, handlersWith([], received));

    const longErr = 'X'.repeat(300);
    await new Promise<void>((resolve, reject) => {
      const sock = createConnection(socketPath);
      let buf = '';
      const acks: Array<{ requestType?: string; ok?: boolean }> = [];
      sock.on('error', reject);
      sock.on('connect', () => {
        sock.write(
          `${JSON.stringify({
            type: 'beacon',
            event: {
              kind: 'compact_end',
              agentType: 'pi',
              sessionId: 'norm-audit-sess',
              ts: 1_736_200_000_000,
              compaction: {
                triggerSource: 'vigil_auto',
                outcome: 'failed',
                timedOut: true,
                errorMessage: `  ${longErr}  `,
                circuitState: 'backoff',
                circuitReason: 'invalid_reason',
                tokensBefore: 480_000,
                durationMs: 30_000,
              },
            },
          })}\n`,
        );
        sock.write(
          `${JSON.stringify({
            type: 'auto_compact_audit_get',
            windowDays: 0,
          })}\n`,
        );
      });
      sock.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        let idx = buf.indexOf('\n');
        while (idx !== -1) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (line.length > 0) {
            const msg = JSON.parse(line) as { type?: string; requestType?: string; ok?: boolean };
            if (msg.type === 'ack') {
              acks.push(msg);
              if (acks.length >= 2) {
                sock.end();
                expect(acks.find((a) => a.requestType === 'beacon')?.ok).toBe(true);
                expect(acks.find((a) => a.requestType === 'auto_compact_audit_get')?.ok).toBe(false);
                resolve();
              }
            }
          }
          idx = buf.indexOf('\n');
        }
      });
    });

    expect(received.beacons).toHaveLength(1);
    const comp = received.beacons[0]?.compaction;
    expect(comp?.timedOut).toBe(true);
    expect(comp?.errorMessage?.length).toBe(240);
    expect(comp?.circuitState).toBe('backoff');
    expect(comp?.circuitReason).toBeUndefined();
    await server.stop();
  });
});
