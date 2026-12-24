import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { AgentPulsePolicy } from '@agentpulse/policy';

const recordedLstatPaths: string[] = [];
const recordedConnectPaths: string[] = [];

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    lstatSync: ((target: Parameters<typeof actual.lstatSync>[0], ...rest: unknown[]) => {
      if (typeof target === 'string') {
        recordedLstatPaths.push(target);
      }
      return (actual.lstatSync as (...args: unknown[]) => unknown)(target, ...rest);
    }) as typeof actual.lstatSync,
  };
});

vi.mock('node:net', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:net')>();
  return {
    ...actual,
    connect: ((...args: unknown[]) => {
      if (typeof args[0] === 'string') {
        recordedConnectPaths.push(args[0]);
      }
      return (actual.connect as (...a: unknown[]) => unknown)(...args);
    }) as typeof actual.connect,
  };
});

import { resolveSocketPath as resolvePiBeaconSocketPath } from '../../extensions/pi/agent-pulse-beacon.js';
import { defaultSocketPath } from '../../src/adapters/ipc/index.js';
import { handleAgyPreToolUse } from '../../src/app/agy-hook.js';
import { handleClaudeHook } from '../../src/app/claude-hook.js';
import { handleCodexHook } from '../../src/app/codex-hook.js';
import { handleCopilotHook } from '../../src/app/copilot-hook.js';

function hostLiveSocketPath(): string {
  if (process.platform === 'win32') {
    return '\\\\.\\pipe\\agent-pulse';
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  return `/tmp/agent-pulse-${uid}.sock`;
}

const CONFIRM_POLICY: AgentPulsePolicy = {
  version: 1,
  commandGuards: [
    {
      id: 'confirm-git-commit',
      pattern: '\\bgit\\s+commit\\b',
      action: 'confirm',
      reason: '提交前需人工确认',
    },
  ],
  codeRules: [],
  deliveryContracts: [],
};

describe('Vitest IPC socket isolation', () => {
  const initialSocketEnv = process.env.AGENT_PULSE_SOCKET_PATH;
  const tempDirs: string[] = [];

  beforeEach(() => {
    recordedLstatPaths.length = 0;
    recordedConnectPaths.length = 0;
  });

  afterEach(async () => {
    if (initialSocketEnv === undefined) {
      delete process.env.AGENT_PULSE_SOCKET_PATH;
    } else {
      process.env.AGENT_PULSE_SOCKET_PATH = initialSocketEnv;
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir !== undefined) {
        await rm(dir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  });

  it('setup-isolate-ipc 预置隔离 socket，且删除 env 后 defaultSocketPath / Pi beacon 仍不回落宿主机线上 socket', () => {
    const liveSock = hostLiveSocketPath();
    expect(process.env.AGENT_PULSE_SOCKET_PATH).toBeTruthy();
    expect(process.env.AGENT_PULSE_SOCKET_PATH).not.toBe(liveSock);
    expect(process.env.AGENT_PULSE_SOCKET_PATH).toContain('vitest-isolated');

    delete process.env.AGENT_PULSE_SOCKET_PATH;
    const daemonDefault = defaultSocketPath();
    const piDefault = resolvePiBeaconSocketPath();

    expect(daemonDefault).not.toBe(liveSock);
    expect(daemonDefault).toContain(`vitest-isolated-${process.pid}`);
    expect(piDefault).not.toBe(liveSock);
    expect(piDefault).toContain(`vitest-isolated-${process.pid}`);
  });

  it('四大 Hook 处理器省略 socketPath / sendBeacon 且清空 env 时，绝不探测或连接宿主机线上 socket', async () => {
    const liveSock = hostLiveSocketPath();
    const expectedIsolated = `vitest-isolated-${process.pid}`;
    const root = await mkdtemp(path.join(os.tmpdir(), 'vigil-ipc-iso-'));
    tempDirs.push(root);
    const homeDir = path.join(root, 'home');
    const guardStateDir = path.join(root, 'guard-state');
    const policyDbPath = path.join(root, 'trace.db');

    delete process.env.AGENT_PULSE_SOCKET_PATH;

    // 1. 复现 p3-agy / agy-hook.test.ts 泄漏链路：BypassSandbox: true + confirm 规则且未传 socketPath / sendBeacon
    await handleAgyPreToolUse(
      {
        conversationId: 'iso-agy',
        workspacePaths: [root],
        toolCall: {
          name: 'run_command',
          args: { CommandLine: 'git commit -m "iso"', BypassSandbox: true },
        },
      },
      {
        policy: CONFIRM_POLICY,
        homeDir,
        guardStateDir,
        policyDbPath,
      },
    );

    // 2. Claude Hook（未传 socketPath / sendBeacon）
    await handleClaudeHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'iso-claude',
        cwd: root,
        tool_name: 'Bash',
        tool_input: { command: 'git status' },
      },
      {
        policy: CONFIRM_POLICY,
        homeDir,
        guardStateDir,
        policyDbPath,
      },
    );

    // 3. Codex Hook（未传 socketPath / sendBeacon）
    await handleCodexHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'iso-codex',
        cwd: root,
        tool_name: 'shell_command',
        tool_input: { command: ['zsh', '-lc', 'git status'] },
      },
      {
        policy: CONFIRM_POLICY,
        homeDir,
        guardStateDir,
        policyDbPath,
        codexRoot: path.join(homeDir, '.codex'),
      },
    );

    // 4. Copilot Hook（未传 socketPath / sendBeacon）
    await handleCopilotHook(
      {
        sessionId: 'iso-copilot',
        cwd: root,
        toolName: 'bash',
        toolArgs: { command: 'git status' },
      },
      {
        eventName: 'preToolUse',
        policy: CONFIRM_POLICY,
        homeDir,
        guardStateDir,
        policyDbPath,
      },
    );

    expect(recordedLstatPaths).not.toContain(liveSock);
    expect(recordedConnectPaths).not.toContain(liveSock);
    expect(
      recordedLstatPaths.some((p) => p.includes(expectedIsolated)),
    ).toBe(true);
  });
});
