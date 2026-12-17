import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  UnixSocketClient,
  UnixSocketServer,
} from '../src/adapters/ipc/index.js';
import { MAX_IPC_LINE_BYTES } from '../src/adapters/ipc/unix-socket-client.js';
import {
  DEFAULT_RUNTIME_STATE_MAX_AGE_MS,
  RuntimeStateStore,
} from '../src/app/daemon/runtime-state-store.js';
// @ts-expect-error -- JS/untyped Pi extension with @ts-nocheck
import { captureTerminalHint } from '../extensions/pi/agent-pulse-beacon.ts';
import {
  captureTerminalRoutingHint,
  parsePsPpidTtyOutput,
} from '../src/app/terminal-env.js';
import type { IpcServerMessage } from '../src/ports/index.js';

const tempDirs: string[] = [];
const activeClients: UnixSocketClient[] = [];
const activeServers: UnixSocketServer[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function waitFor<T>(
  probe: () => T | undefined | null | false,
  label: string,
  timeoutMs = 5000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const val = probe();
    if (val) return val;
    if (Date.now() > deadline) {
      throw new Error(`等待「${label}」超时（${timeoutMs}ms）`);
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

afterEach(async () => {
  for (const client of activeClients.splice(0)) {
    try {
      client.close();
    } catch {
      /* 忽略 */
    }
  }
  for (const server of activeServers.splice(0)) {
    try {
      await server.stop();
    } catch {
      /* 忽略 */
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir === undefined) continue;
    await rm(dir, { recursive: true, force: true });
  }
});

describe('RuntimeStateStore 轻量持久化', () => {
  it('scheduleSave 防抖 + flushSave 0o600 原子写 + loadFresh 恢复并过滤过期条目', async () => {
    const dir = await makeTempDir('agentpulse-runtime-');
    const filePath = path.join(dir, 'nested', 'runtime-sessions.json');

    let fakeNow = 1_735_000_000_000;
    const store = new RuntimeStateStore({
      filePath,
      debounceMs: 40,
      now: () => fakeNow,
    });

    // 连续 scheduleSave 合并为最后一次快照
    store.scheduleSave({
      sessions: {
        'pi:old': {
          source: 'pi',
          lastActivityAt: fakeNow - DEFAULT_RUNTIME_STATE_MAX_AGE_MS - 1,
          cwd: '/tmp/old',
        },
      },
      dismissedCompletedWorkspaces: {},
    });

    store.scheduleSave({
      sessions: {
        'pi:fresh': {
          source: 'pi',
          title: '修复路由',
          cwd: '/work/agentBuild',
          lastActivityAt: fakeNow - 60_000,
          terminal: {
            termProgram: 'ghostty',
            termBundleId: 'com.mitchellh.ghostty',
            tmuxPane: '%12',
            cmuxSurfaceId: 'surf-9',
            zellijPaneId: 'terminal_3',
            itermSessionId: 'IT-1',
            tty: '/dev/ttys007',
          },
        },
        'claude-code:stale': {
          source: 'claude-code',
          title: '陈旧会话',
          cwd: '/work/old',
          lastActivityAt: fakeNow - DEFAULT_RUNTIME_STATE_MAX_AGE_MS - 10_000,
        },
      },
      dismissedCompletedWorkspaces: {
        '/work/fresh-done': fakeNow - 120_000,
        '/work/stale-done': fakeNow - DEFAULT_RUNTIME_STATE_MAX_AGE_MS - 500,
      },
    });

    // 立即 flushSave 刷盘
    store.flushSave();

    const fileStat = await stat(filePath);
    expect(fileStat.mode & 0o777).toBe(0o600);

    const raw = JSON.parse(await readFile(filePath, 'utf8')) as { version: number; savedAt: number };
    expect(raw.version).toBe(1);
    expect(raw.savedAt).toBe(fakeNow);

    // 30 分钟内的新鲜条目完整恢复，超 30 分钟的条目自动丢弃
    const loaded = store.loadFresh();
    expect(loaded.version).toBe(1);
    expect(Object.keys(loaded.sessions)).toEqual(['pi:fresh']);
    expect(loaded.sessions['pi:fresh']).toEqual({
      source: 'pi',
      title: '修复路由',
      cwd: '/work/agentBuild',
      lastActivityAt: fakeNow - 60_000,
      terminal: {
        termProgram: 'ghostty',
        termBundleId: 'com.mitchellh.ghostty',
        tmuxPane: '%12',
        cmuxSurfaceId: 'surf-9',
        zellijPaneId: 'terminal_3',
        itermSessionId: 'IT-1',
        tty: '/dev/ttys007',
      },
    });
    expect(loaded.dismissedCompletedWorkspaces).toEqual({
      '/work/fresh-done': fakeNow - 120_000,
    });

    // 验证防抖定时器确实能自动写盘
    fakeNow += 5_000;
    store.scheduleSave({
      sessions: {
        'codex:debounced': {
          source: 'codex',
          lastActivityAt: fakeNow,
        },
      },
      dismissedCompletedWorkspaces: {},
    });
    await new Promise((resolve) => setTimeout(resolve, 120));
    const reloaded = store.loadFresh();
    expect(Object.keys(reloaded.sessions)).toEqual(['codex:debounced']);
    store.dispose();
  });

  it('JSON 损坏、版本不匹配或文件缺失时容错返回空状态不崩溃', async () => {
    const dir = await makeTempDir('agentpulse-corrupt-');
    const filePath = path.join(dir, 'runtime-sessions.json');
    const store = new RuntimeStateStore({ filePath });

    // 文件不存在
    expect(store.loadFresh()).toEqual({
      version: 1,
      savedAt: 0,
      sessions: {},
      dismissedCompletedWorkspaces: {},
    });

    // 损坏 JSON
    await writeFile(filePath, '{not-valid-json', 'utf8');
    expect(store.loadFresh()).toEqual({
      version: 1,
      savedAt: 0,
      sessions: {},
      dismissedCompletedWorkspaces: {},
    });

    // 非法 version / 字段畸形
    await writeFile(
      filePath,
      JSON.stringify({ version: 99, sessions: { a: { source: 'pi', lastActivityAt: Date.now() } } }),
      'utf8',
    );
    expect(store.loadFresh()).toEqual({
      version: 1,
      savedAt: 0,
      sessions: {},
      dismissedCompletedWorkspaces: {},
    });
  });

  it('pinnedWorkspaceIds 持久化不受 maxAgeMs 过期清理，且兼容缺失该字段的旧状态文件', async () => {
    const dir = await makeTempDir('agentpulse-runtime-pins-');
    const filePath = path.join(dir, 'runtime-sessions.json');
    let fakeNow = 1_760_000_000_000;
    const store = new RuntimeStateStore({
      filePath,
      debounceMs: 20,
      now: () => fakeNow,
    });

    store.flushSave({
      sessions: {
        'pi:old': {
          source: 'pi',
          lastActivityAt: fakeNow - DEFAULT_RUNTIME_STATE_MAX_AGE_MS - 60_000,
        },
      },
      dismissedCompletedWorkspaces: {},
      pinnedWorkspaceIds: [' /work/repo-a ', '', 'ext:TRA-1847', '/work/repo-a'],
    });

    // 即使推进 5 小时，pinnedWorkspaceIds 仍完整保留（不会像 session 一样 30 分钟过期）
    fakeNow += 5 * 60 * 60 * 1000;
    const loaded = store.loadFresh();
    expect(loaded.sessions).toEqual({});
    expect(loaded.pinnedWorkspaceIds).toEqual(['/work/repo-a', 'ext:TRA-1847']);

    // 旧格式文件不含 pinnedWorkspaceIds 时兼容返回
    await writeFile(
      filePath,
      JSON.stringify({
        version: 1,
        savedAt: fakeNow,
        sessions: {},
        dismissedCompletedWorkspaces: {},
      }),
      'utf8',
    );
    const legacyLoaded = store.loadFresh();
    expect(legacyLoaded.pinnedWorkspaceIds).toBeUndefined();
    store.dispose();
  });
});

describe('UnixSocketClient 健壮性（超长行截断防护 + 首次失败重连）', () => {
  it('导出 MAX_IPC_LINE_BYTES = 4MB 并在收到超长行/无换行流时安全丢弃且恢复后续消息', async () => {
    expect(MAX_IPC_LINE_BYTES).toBe(4 * 1024 * 1024);

    const dir = await makeTempDir('agentpulse-ipc-line-');
    const socketPath = path.join(dir, 'pulse.sock');

    const rawServer = createServer((socket) => {
      socket.on('error', () => {
        /* 忽略 */
      });
      // 先发一条正常消息，再分块发一段无换行超长流，最后发第二条正常消息
      socket.write(`${JSON.stringify({ type: 'pong', ts: 1 })}\n`);
      setTimeout(() => {
        if (socket.destroyed) return;
        socket.write('x'.repeat(2048));
        setTimeout(() => {
          if (socket.destroyed) return;
          socket.write('y'.repeat(2048));
          socket.write('\n');
          socket.write(`${JSON.stringify({ type: 'pong', ts: 2 })}\n`);
        }, 15);
      }, 15);
    });

    await new Promise<void>((resolve, reject) => {
      rawServer.once('error', reject);
      rawServer.listen(socketPath, () => resolve());
    });

    const client = new UnixSocketClient({
      socketPath,
      autoSubscribe: false,
      reconnect: false,
      maxLineBytes: 512,
    });
    activeClients.push(client);

    try {
      const received: IpcServerMessage[] = [];
      client.onMessage((msg) => received.push(msg));
      await client.connect();

      await waitFor(
        () => received.filter((m) => m.type === 'pong').length === 2,
        '超长行过滤后仍收到两条 pong',
      );
      expect(received).toEqual([
        { type: 'pong', ts: 1 },
        { type: 'pong', ts: 2 },
      ]);
    } finally {
      client.close();
      rawServer.closeAllConnections?.();
      await new Promise<void>((resolve) => rawServer.close(() => resolve()));
    }
  });

  it('reconnectOnInitialFailure 开启时，Daemon 晚启动也能指数退避重连成功', async () => {
    const dir = await makeTempDir('agentpulse-ipc-retry-');
    const socketPath = path.join(dir, 'pulse.sock');

    const client = new UnixSocketClient({
      socketPath,
      reconnect: true,
      reconnectOnInitialFailure: true,
      reconnectIntervalMs: 50,
      maxReconnectIntervalMs: 200,
    });
    activeClients.push(client);

    const statuses: string[] = [];
    const messages: IpcServerMessage[] = [];
    client.onStatus((status) => statuses.push(status));
    client.onMessage((msg) => messages.push(msg));

    // Daemon 尚未启动：connect() 不抛致命错误，转入后台指数退避重连
    await client.connect();
    expect(statuses).toEqual([]);

    // 稍后启动 Daemon
    await new Promise((resolve) => setTimeout(resolve, 120));
    const server = new UnixSocketServer({ socketPath });
    activeServers.push(server);
    await server.start({
      getSnapshot: () => [],
      onBeacon: () => {},
    });

    await waitFor(() => statuses.includes('connected'), '首次失败后后台重连成功', 5000);
    await waitFor(() => messages.some((m) => m.type === 'snapshot'), '重连后自动订阅收到快照', 5000);
  });
});

describe('captureTerminalRoutingHint 边界与规范化', () => {
  it('规范化 zellijPaneId / cmuxSurfaceId / itermSessionId 与桌面 GUI 宿主环境变量隔离', () => {
    const zellijCmux = captureTerminalRoutingHint(
      {
        ZELLIJ_PANE_ID: 'terminal_5',
        CMUX_SURFACE_ID: 'surface-abc',
        TTY: 'ttys009',
      },
      { ppid: 0, skipSubprocess: true },
    );
    expect(zellijCmux).toEqual({
      termProgram: 'cmux',
      tty: '/dev/ttys009',
      zellijPaneId: 'terminal_5',
      cmuxSurfaceId: 'surface-abc',
    });

    // plugin_1 应被忽略，不作为终端 pane
    const pluginPane = captureTerminalRoutingHint(
      {
        TERM_PROGRAM: 'ghostty',
        ZELLIJ_PANE_ID: 'plugin_1',
      },
      { ppid: 0, skipSubprocess: true },
    );
    expect(pluginPane).toEqual({
      termProgram: 'ghostty',
    });

    // WorkBuddy.app 即使继承外层终端变量，也不应把外层 tmux/ghostty 环境错贴给 GUI 客户端
    const workbuddyBundle = captureTerminalRoutingHint(
      {
        __CFBundleIdentifier: 'com.tencent.workbuddy.mac',
        TERM_PROGRAM: 'ghostty',
        TMUX_PANE: '%7',
        ITERM_SESSION_ID: 'w0t0p0:XYZ',
        ZELLIJ_PANE_ID: 'terminal_2',
      },
      { ppid: 1234, skipSubprocess: true },
    );
    expect(workbuddyBundle).toEqual({
      termBundleId: 'com.tencent.workbuddy.mac',
      hostPid: 1234,
    });

    const workbuddyNoTty = captureTerminalRoutingHint(
      {
        TERM_PROGRAM: 'ghostty',
        __CFBundleIdentifier: 'com.mitchellh.ghostty',
        TMUX_PANE: '%7',
      },
      { ppid: 4567, skipSubprocess: true, hostSource: 'workbuddy' },
    );
    expect(workbuddyNoTty).toEqual({ hostPid: 4567 });
  });

  it('parsePsPpidTtyOutput 解析父进程 PID 与 TTY 并过滤无效标记', () => {
    expect(parsePsPpidTtyOutput('  1234 ttys005\n')).toEqual({
      ppid: 1234,
      tty: '/dev/ttys005',
    });
    expect(parsePsPpidTtyOutput('  42 /dev/ttys009\n')).toEqual({
      ppid: 42,
      tty: '/dev/ttys009',
    });
    expect(parsePsPpidTtyOutput('  99 pts/3\n')).toEqual({
      ppid: 99,
      tty: '/dev/pts/3',
    });
    expect(parsePsPpidTtyOutput('  1 ??\n')).toEqual({ ppid: 1 });
    expect(parsePsPpidTtyOutput('  777 ?\n')).toEqual({ ppid: 777 });
    expect(parsePsPpidTtyOutput('  555 /dev/tty\n')).toEqual({ ppid: 555 });
    expect(parsePsPpidTtyOutput('   \n')).toEqual({});
    expect(parsePsPpidTtyOutput('invalid ttys001')).toEqual({});
  });

  it('Pi beacon captureTerminalHint 规范化 TTY、推断 termProgram 并剥离 iTerm session ID', () => {
    const ghostty = captureTerminalHint(
      {
        TERM: 'xterm-ghostty',
        SSH_TTY: 'ttys012',
      },
      { skipSubprocess: true },
    );
    expect(ghostty).toMatchObject({
      termProgram: 'ghostty',
      tty: '/dev/ttys012',
    });

    const iterm = captureTerminalHint(
      {
        ITERM_SESSION_ID: 'w0t0p0:ABC-123-XYZ',
        TTY: '/dev/ttys008',
      },
      { skipSubprocess: true },
    );
    expect(iterm).toMatchObject({
      termProgram: 'iTerm.app',
      itermSessionId: 'ABC-123-XYZ',
      tty: '/dev/ttys008',
    });

    const invalidTty = captureTerminalHint(
      {
        TERM: 'xterm-kitty',
        TTY: '??',
        TMUX_PANE: '%4',
      },
      { skipSubprocess: true },
    );
    expect(invalidTty?.termProgram).toBe('kitty');
    expect(invalidTty?.tmuxPane).toBe('%4');
    expect(invalidTty?.tmuxClientTty).toBeUndefined();

    const cmux = captureTerminalHint(
      {
        CMUX_WORKSPACE_ID: 'ws-1',
        ZELLIJ_PANE_ID: 'plugin_1',
      },
      { skipSubprocess: true },
    );
    expect(cmux?.termProgram).toBe('cmux');
    expect(cmux?.zellijPaneId).toBeUndefined();

    const wezterm = captureTerminalHint(
      {
        WEZTERM_PANE: '2',
        TERM_PROGRAM: 'WezTerm-nightly',
      },
      { skipSubprocess: true },
    );
    expect(wezterm?.termProgram).toBe('WezTerm-nightly');
    expect(wezterm?.weztermPane).toBe('2');

    const weztermInferred = captureTerminalHint(
      {
        WEZTERM_PANE: '3',
      },
      { skipSubprocess: true },
    );
    expect(weztermInferred?.termProgram).toBe('WezTerm');
  });
});
