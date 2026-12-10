import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AgentPulsePolicy } from '@agentpulse/policy';

import {
  consumeHeadlessSteeringSync,
  enqueueHeadlessSteeringSync,
  peekHeadlessSteeringSync,
} from '../../src/adapters/headless-steering/fs-steering-store.js';
import {
  CLAUDE_PERMISSION_TIMEOUT_MS,
  handleClaudeHook,
} from '../../src/app/claude-hook.js';
import {
  CODEX_PERMISSION_TIMEOUT_MS,
  handleCodexHook,
} from '../../src/app/codex-hook.js';
import { renderLaunchAgentPlist } from '../../src/app/launch-agent.js';
import type { BeaconEvent, InteractionRequest } from '../../src/ports/index.js';
// @ts-expect-error -- JS/untyped Pi extension with @ts-nocheck
import { requestInteraction as piRequestInteraction } from '../../extensions/pi/agent-pulse-beacon.ts';

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];
const prevSocketEnv = process.env.AGENT_PULSE_SOCKET_PATH;

async function makeTempDir(prefix = 'vigil-batch3-hygiene-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  if (prevSocketEnv === undefined) delete process.env.AGENT_PULSE_SOCKET_PATH;
  else process.env.AGENT_PULSE_SOCKET_PATH = prevSocketEnv;

  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
});

const TEST_POLICY: AgentPulsePolicy = {
  version: 1,
  commandGuards: [
    {
      id: 'deny-force-push',
      pattern: '\\bgit\\s+push\\b.*--force',
      action: 'deny',
      reason: '严禁强制推送',
    },
    {
      id: 'confirm-rm',
      pattern: '\\brm\\s+-rf\\b',
      action: 'confirm',
      reason: '删除操作需人类确认',
    },
  ],
  codeRules: [
    {
      id: 'protect-env',
      files: ['.env', '.env.*'],
      protectPath: true,
      severity: 'red',
      reason: '禁止直接修改 .env 文件',
    },
    {
      id: 'warn-console',
      files: ['src/**'],
      forbidPattern: '\\bconsole\\.log\\(',
      severity: 'amber',
      reason: '避免残留 console.log',
    },
  ],
  deliveryContracts: [],
};

describe('P1-16: PreToolUse 本地/交互拦截不产生幽灵 executing_tool，且不吞掉 soft_inject 纠偏', () => {
  it('Claude PreToolUse 被 codeRules / commandGuards / 交互拒绝 / hard_brake 拦截时不发送 tool_start，放行时正常发送', async () => {
    const fakeHome = await makeTempDir();
    const steeringDir = path.join(fakeHome, '.agentpulse', 'steering');
    const headlessCwd = path.join(fakeHome, 'multica_workspaces', 'ws-11111111', 'task11', 'workdir');
    await mkdir(headlessCwd, { recursive: true });

    const beacons: BeaconEvent[] = [];
    const hintedBeacons: BeaconEvent[] = [];

    // 1. codeRules deny -> 无 tool_start / 无 hinted beacon
    const codeDeny = await handleClaudeHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'cl-1',
        cwd: headlessCwd,
        tool_name: 'Write',
        tool_input: { file_path: path.join(headlessCwd, '.env'), content: 'SECRET=1' },
      },
      {
        homeDir: fakeHome,
        steeringDir,
        policy: TEST_POLICY,
        sendBeacon: (ev) => {
          beacons.push(ev);
        },
        sendBeaconWithHint: (ev) => {
          hintedBeacons.push(ev);
          return undefined;
        },
      },
    );
    expect(codeDeny.stdoutJson).toMatchObject({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny' },
    });
    expect(beacons).toHaveLength(0);
    expect(hintedBeacons).toHaveLength(0);

    // 2. commandGuards deny -> 无 tool_start
    const cmdDeny = await handleClaudeHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'cl-1',
        cwd: headlessCwd,
        tool_name: 'Bash',
        tool_input: { command: 'git push --force origin main' },
      },
      {
        homeDir: fakeHome,
        steeringDir,
        policy: TEST_POLICY,
        sendBeacon: (ev) => {
          beacons.push(ev);
        },
      },
    );
    expect(cmdDeny.stdoutJson).toMatchObject({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny' },
    });
    expect(beacons).toHaveLength(0);

    // 3. commandGuards confirm + 用户点击 deny -> 无 tool_start
    const interactiveDeny = await handleClaudeHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'cl-1',
        cwd: headlessCwd,
        tool_name: 'Bash',
        tool_input: { command: 'rm -rf /tmp/demo' },
      },
      {
        homeDir: fakeHome,
        steeringDir,
        policy: TEST_POLICY,
        sendBeacon: (ev) => {
          beacons.push(ev);
        },
        requestInteraction: async (req) => ({
          requestId: req.requestId,
          action: 'deny',
          reason: '不要删',
        }),
      },
    );
    expect(interactiveDeny.stdoutJson).toMatchObject({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny' },
    });
    expect(beacons).toHaveLength(0);

    // 4. hard_brake -> 无 tool_start
    enqueueHeadlessSteeringSync({
      cwd: headlessCwd,
      sessionId: 'cl-1',
      mode: 'hard_brake',
      message: '立即停止',
      steeringDir,
    });
    const brakeDeny = await handleClaudeHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'cl-1',
        cwd: headlessCwd,
        tool_name: 'Read',
        tool_input: { file_path: 'README.md' },
      },
      {
        homeDir: fakeHome,
        steeringDir,
        policy: TEST_POLICY,
        sendBeacon: (ev) => {
          beacons.push(ev);
        },
      },
    );
    expect(brakeDeny.stdoutJson).toMatchObject({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny' },
    });
    expect(beacons).toHaveLength(0);

    // 5. commandGuards confirm + 用户允许 -> 正常补发 tool_start
    const interactiveAllow = await handleClaudeHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'cl-1',
        cwd: headlessCwd,
        tool_name: 'Bash',
        tool_input: { command: 'rm -rf /tmp/demo' },
      },
      {
        homeDir: fakeHome,
        steeringDir,
        policy: TEST_POLICY,
        sendBeacon: (ev) => {
          beacons.push(ev);
        },
        requestInteraction: async (req) => ({
          requestId: req.requestId,
          action: 'allow',
        }),
      },
    );
    expect(interactiveAllow.stdoutJson).toMatchObject({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' },
    });
    expect(beacons.map((b) => b.kind)).toEqual(['tool_start']);
  });

  it('Claude PreToolUse 在本地/交互拒绝时不吞掉 soft_inject，而在下一次放行工具调用时注入；hard_brake 仍优先于其他规则', async () => {
    const fakeHome = await makeTempDir();
    const steeringDir = path.join(fakeHome, '.agentpulse', 'steering');
    const headlessCwd = path.join(fakeHome, 'multica_workspaces', 'ws-22222222', 'task22', 'workdir');
    await mkdir(headlessCwd, { recursive: true });

    enqueueHeadlessSteeringSync({
      cwd: headlessCwd,
      sessionId: 'cl-steer',
      mode: 'soft_inject',
      message: '改用 vitest 跑单测',
      steeringDir,
    });

    // 命中 codeRules deny -> soft_inject 不应被消费丢弃
    await handleClaudeHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'cl-steer',
        cwd: headlessCwd,
        tool_name: 'Write',
        tool_input: { file_path: path.join(headlessCwd, '.env'), content: 'X=1' },
      },
      { homeDir: fakeHome, steeringDir, policy: TEST_POLICY, sendBeacon: () => undefined },
    );
    expect(peekHeadlessSteeringSync(headlessCwd, { sessionId: 'cl-steer', steeringDir })?.mode).toBe('soft_inject');

    // 命中 commandGuards deny -> soft_inject 仍保留
    await handleClaudeHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'cl-steer',
        cwd: headlessCwd,
        tool_name: 'Bash',
        tool_input: { command: 'git push --force origin main' },
      },
      { homeDir: fakeHome, steeringDir, policy: TEST_POLICY, sendBeacon: () => undefined },
    );
    expect(peekHeadlessSteeringSync(headlessCwd, { sessionId: 'cl-steer', steeringDir })?.mode).toBe('soft_inject');

    // 命中交互 confirm 并被拒绝 -> soft_inject 仍保留
    await handleClaudeHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'cl-steer',
        cwd: headlessCwd,
        tool_name: 'Bash',
        tool_input: { command: 'rm -rf /tmp/foo' },
      },
      {
        homeDir: fakeHome,
        steeringDir,
        policy: TEST_POLICY,
        sendBeacon: () => undefined,
        requestInteraction: async (req) => ({ requestId: req.requestId, action: 'deny', reason: 'no' }),
      },
    );
    expect(peekHeadlessSteeringSync(headlessCwd, { sessionId: 'cl-steer', steeringDir })?.mode).toBe('soft_inject');

    // 下一次合法 PreToolUse -> 成功消费并注入 additionalContext，同时发出 tool_start
    const okBeacons: BeaconEvent[] = [];
    const passed = await handleClaudeHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'cl-steer',
        cwd: headlessCwd,
        tool_name: 'Read',
        tool_input: { file_path: 'src/index.ts' },
      },
      {
        homeDir: fakeHome,
        steeringDir,
        policy: TEST_POLICY,
        sendBeacon: (ev) => {
          okBeacons.push(ev);
        },
      },
    );
    expect(passed.stdoutJson).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        additionalContext: expect.stringContaining('改用 vitest 跑单测'),
      },
    });
    expect(okBeacons.map((b) => b.kind)).toEqual(['tool_start']);
    expect(consumeHeadlessSteeringSync(headlessCwd, { sessionId: 'cl-steer', steeringDir })).toBeUndefined();

    // hard_brake 即使遇到同时命中 codeRules deny 的工具，也必须优先于其他规则生效并被消费
    enqueueHeadlessSteeringSync({
      cwd: headlessCwd,
      sessionId: 'cl-steer',
      mode: 'hard_brake',
      message: '最高优先级紧急叫停',
      steeringDir,
    });
    const brakeFirst = await handleClaudeHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'cl-steer',
        cwd: headlessCwd,
        tool_name: 'Write',
        tool_input: { file_path: path.join(headlessCwd, '.env'), content: 'X=1' },
      },
      { homeDir: fakeHome, steeringDir, policy: TEST_POLICY, sendBeacon: () => undefined },
    );
    expect(brakeFirst.stdoutJson).toMatchObject({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: expect.stringContaining('最高优先级紧急叫停'),
      },
    });
    expect(consumeHeadlessSteeringSync(headlessCwd, { sessionId: 'cl-steer', steeringDir })).toBeUndefined();
  });

  it('Codex PreToolUse 拦截时不发 tool_start 且不吞掉 soft_inject，放行后正常发出并注入', async () => {
    const fakeHome = await makeTempDir();
    const steeringDir = path.join(fakeHome, '.agentpulse', 'steering');
    const configTomlPath = path.join(fakeHome, 'missing-config.toml');
    const headlessCwd = path.join(fakeHome, 'multica_workspaces', 'ws-33333333', 'task33', 'workdir');
    await mkdir(headlessCwd, { recursive: true });

    enqueueHeadlessSteeringSync({
      cwd: headlessCwd,
      sessionId: 'cx-1',
      mode: 'soft_inject',
      message: '请保持向后兼容',
      steeringDir,
    });

    const beacons: BeaconEvent[] = [];

    // 1. apply_patch 命中 protectPath -> deny, 无 tool_start, 保留 soft_inject
    const patchDeny = await handleCodexHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'cx-1',
        cwd: headlessCwd,
        tool_name: 'apply_patch',
        tool_input: { input: '*** Begin Patch\n*** Add File: .env\n+A=1\n*** End Patch' },
      },
      {
        homeDir: fakeHome,
        steeringDir,
        configTomlPath,
        policy: TEST_POLICY,
        sendBeacon: (ev) => {
          beacons.push(ev);
        },
        sendBeaconWithHint: (ev) => {
          beacons.push(ev);
          return undefined;
        },
      },
    );
    expect(patchDeny.stdoutJson).toMatchObject({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny' },
    });
    expect(beacons).toHaveLength(0);
    expect(peekHeadlessSteeringSync(headlessCwd, { sessionId: 'cx-1', steeringDir })?.mode).toBe('soft_inject');

    // 2. commandGuards deny -> 无 tool_start, 保留 soft_inject
    const cmdDeny = await handleCodexHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'cx-1',
        cwd: headlessCwd,
        tool_name: 'shell_command',
        tool_input: { command: ['zsh', '-lc', 'git push --force origin main'] },
      },
      {
        homeDir: fakeHome,
        steeringDir,
        configTomlPath,
        policy: TEST_POLICY,
        sendBeacon: (ev) => {
          beacons.push(ev);
        },
      },
    );
    expect(cmdDeny.stdoutJson).toMatchObject({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny' },
    });
    expect(beacons).toHaveLength(0);
    expect(peekHeadlessSteeringSync(headlessCwd, { sessionId: 'cx-1', steeringDir })?.mode).toBe('soft_inject');

    // 3. request_user_input 在 PreToolUse 中被回答（返回 deny 回灌）-> 无 tool_start, 保留 soft_inject
    const qaDeny = await handleCodexHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'cx-1',
        cwd: headlessCwd,
        tool_name: 'request_user_input',
        tool_input: {
          questions: [{ question: '继续？', options: [{ label: '是' }, { label: '否' }] }],
        },
      },
      {
        homeDir: fakeHome,
        steeringDir,
        configTomlPath,
        policy: TEST_POLICY,
        sendBeacon: (ev) => {
          beacons.push(ev);
        },
        requestInteraction: async (req) => ({
          requestId: req.requestId,
          action: 'answer',
          answers: [{ questionIndex: 0, selectedOptions: ['是'] }],
        }),
      },
    );
    expect(qaDeny.stdoutJson).toMatchObject({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny' },
    });
    expect(beacons).toHaveLength(0);
    expect(peekHeadlessSteeringSync(headlessCwd, { sessionId: 'cx-1', steeringDir })?.mode).toBe('soft_inject');

    // 4. 交互 confirm 被拒 -> 无 tool_start, 保留 soft_inject
    const confirmDeny = await handleCodexHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'cx-1',
        cwd: headlessCwd,
        tool_name: 'Bash',
        tool_input: { command: 'rm -rf /tmp/cx' },
      },
      {
        homeDir: fakeHome,
        steeringDir,
        configTomlPath,
        policy: TEST_POLICY,
        sendBeacon: (ev) => {
          beacons.push(ev);
        },
        requestInteraction: async (req) => ({ requestId: req.requestId, action: 'deny', reason: '拒绝' }),
      },
    );
    expect(confirmDeny.stdoutJson).toMatchObject({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny' },
    });
    expect(beacons).toHaveLength(0);
    expect(peekHeadlessSteeringSync(headlessCwd, { sessionId: 'cx-1', steeringDir })?.mode).toBe('soft_inject');

    // 5. 合法 shell 命令放行 -> 注入 soft_inject 且发出 tool_start
    const shellAllow = await handleCodexHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'cx-1',
        cwd: headlessCwd,
        tool_name: 'Bash',
        tool_input: { command: 'npm test' },
      },
      {
        homeDir: fakeHome,
        steeringDir,
        configTomlPath,
        policy: TEST_POLICY,
        sendBeacon: (ev) => {
          beacons.push(ev);
        },
      },
    );
    expect(shellAllow.stdoutJson).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        additionalContext: expect.stringContaining('请保持向后兼容'),
      },
    });
    expect(beacons.map((b) => b.kind)).toEqual(['tool_start']);
  });
});

describe('P2-6: Hook 超时安全余量、LaunchAgent PATH 与 Pi Beacon 定时器 unref', () => {
  it('Claude & Codex Hook 交互取消人为短超时（默认 expiresAt = 0，由用户操作或断连收口）', async () => {
    expect(CLAUDE_PERMISSION_TIMEOUT_MS).toBe(0);
    expect(CODEX_PERMISSION_TIMEOUT_MS).toBe(0);

    const captured: InteractionRequest[] = [];
    await handleClaudeHook(
      {
        hook_event_name: 'PermissionRequest',
        session_id: 'cl-timeout-check',
        cwd: '/tmp',
        tool_name: 'Bash',
        tool_input: { command: 'ls' },
      },
      {
        sendBeacon: () => undefined,
        requestInteraction: async (req) => {
          captured.push(req);
          return { requestId: req.requestId, action: 'allow' };
        },
      },
    );
    const dir = await makeTempDir();
    const missingToml = path.join(dir, 'missing.toml');
    await handleCodexHook(
      {
        hook_event_name: 'PermissionRequest',
        session_id: 'cx-timeout-check',
        cwd: dir,
        tool_name: 'Bash',
        tool_input: { command: 'ls' },
      },
      {
        configTomlPath: missingToml,
        sendBeacon: () => undefined,
        requestInteraction: async (req) => {
          captured.push(req);
          return { requestId: req.requestId, action: 'allow' };
        },
      },
    );

    expect(captured).toHaveLength(2);
    expect(captured[0]!.expiresAt).toBe(0);
    expect(captured[1]!.expiresAt).toBe(0);
  });

  it('LaunchAgent plist 默认 PATH 包含 /usr/sbin 与 /sbin 以便调用 lsof/sysctl', () => {
    const xml = renderLaunchAgentPlist({
      nodePath: '/opt/homebrew/bin/node',
      cliPath: '/work/dist/app/cli.js',
      workingDirectory: '/work',
      homeDir: '/Users/tester',
    });
    expect(xml).toContain('/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin');
  });

  it('Pi beacon requestInteraction 保持有界超时定时器 ref 并在响应后立即 clearTimeout（防无窗 Pi 1.9.0 静默早退）', async () => {
    const dir = await makeTempDir();
    const socketPath = path.join(dir, 'pi-unref.sock');
    process.env.AGENT_PULSE_SOCKET_PATH = socketPath;

    const server = createServer((socket) => {
      socket.on('data', (chunk) => {
        const line = chunk.toString('utf8').trim();
        if (!line) return;
        const parsed = JSON.parse(line) as { request?: { requestId?: string } };
        if (parsed.request?.requestId) {
          socket.write(
            `${JSON.stringify({
              type: 'interaction_result',
              response: { requestId: parsed.request.requestId, action: 'allow' },
            })}\n`,
          );
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    );

    const realSetTimeout = globalThis.setTimeout;
    const clearSpy = vi.spyOn(globalThis, 'clearTimeout');
    const unrefSpies: Array<ReturnType<typeof vi.fn>> = [];
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      handler: Parameters<typeof setTimeout>[0],
      timeout?: Parameters<typeof setTimeout>[1],
      ...args: unknown[]
    ) => {
      const handle = realSetTimeout(handler, timeout, ...args);
      const origUnref = handle.unref.bind(handle);
      const spy = vi.fn(() => origUnref());
      handle.unref = spy;
      unrefSpies.push(spy);
      return handle;
    }) as typeof setTimeout);

    const res = await piRequestInteraction(
      { requestId: 'pi-unref-1', kind: 'permission', agentType: 'pi', sessionId: 's1' },
      5_000,
    );
    expect(res).toEqual({ requestId: 'pi-unref-1', action: 'allow' });
    expect(unrefSpies.length).toBeGreaterThanOrEqual(1);
    expect(unrefSpies.every((spy) => spy.mock.calls.length === 0)).toBe(true);
    expect(clearSpy).toHaveBeenCalled();
  });

  it('Pi beacon requestInteraction 在 timeoutMs = 0 时不挂超时定时器，仍可通过 socket 响应正常收口', async () => {
    const dir = await makeTempDir();
    const socketPath = path.join(dir, 'pi-no-timeout.sock');
    process.env.AGENT_PULSE_SOCKET_PATH = socketPath;

    const server = createServer((socket) => {
      socket.on('data', (chunk) => {
        const line = chunk.toString('utf8').trim();
        if (!line) return;
        const parsed = JSON.parse(line) as { request?: { requestId?: string } };
        if (parsed.request?.requestId) {
          socket.write(
            `${JSON.stringify({
              type: 'interaction_result',
              response: { requestId: parsed.request.requestId, action: 'allow' },
            })}\n`,
          );
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    );

    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const callsBefore = setTimeoutSpy.mock.calls.length;
    const res = await piRequestInteraction(
      { requestId: 'pi-no-timeout-1', kind: 'permission', agentType: 'pi', sessionId: 's1' },
      0,
    );
    expect(res).toEqual({ requestId: 'pi-no-timeout-1', action: 'allow' });
    expect(setTimeoutSpy.mock.calls.length).toBe(callsBefore);
  });
});
