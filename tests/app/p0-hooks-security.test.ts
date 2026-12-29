import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { AgentPulsePolicy } from '@agentpulse/policy';

import { UnixSocketServer } from '../../src/adapters/ipc/index.js';
import { handleClaudeHook } from '../../src/app/claude-hook.js';
import { handleCodexHook } from '../../src/app/codex-hook.js';
import type { BeaconEvent, InteractionRequest, InteractionResponse } from '../../src/ports/index.js';
// @ts-expect-error -- JS/untyped Pi extension with @ts-nocheck
import agentPulseBeacon, {
  clearSessionAlwaysAllow,
} from '../../extensions/pi/agent-pulse-beacon.ts';

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];
const prevSocketEnv = process.env.AGENT_PULSE_SOCKET_PATH;
const prevHomeEnv = process.env.HOME;

async function makeTempDir(prefix = 'vigil-p0-sec-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  if (prevSocketEnv === undefined) delete process.env.AGENT_PULSE_SOCKET_PATH;
  else process.env.AGENT_PULSE_SOCKET_PATH = prevSocketEnv;

  if (prevHomeEnv === undefined) delete process.env.HOME;
  else process.env.HOME = prevHomeEnv;

  for (const fn of cleanups.splice(0).reverse()) {
    try {
      await fn();
    } catch {
      /* ignore */
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

// ============================================================================
// P0-3: Codex approvals_reviewer = auto_review / guardian_subagent 不得旁路门禁
// ============================================================================

describe('P0-3: Codex auto_review / guardian_subagent 不旁路 commandGuards 与无窗防乱推护栏', () => {
  const policy: AgentPulsePolicy = {
    version: 1,
    commandGuards: [
      {
        id: 'deny-force-push',
        pattern: '\\bgit\\s+push\\b.*--force',
        action: 'deny',
        reason: '禁止强制推送远端分支',
      },
      {
        id: 'confirm-publish',
        pattern: '\\bnpm\\s+publish\\b',
        action: 'confirm',
        reason: '发包需人类确认',
      },
    ],
    codeRules: [],
    deliveryContracts: [],
  };

  it('auto_review 与 guardian_subagent 模式下仍拦截 rules.json deny/confirm 命令，仅让渡未命中规则的原生弹窗', async () => {
    const dir = await makeTempDir();
    const configTomlPath = path.join(dir, 'config.toml');
    await writeFile(configTomlPath, 'approvals_reviewer = "auto_review"\n', 'utf8');

    // 1. PreToolUse 命中 deny commandGuard -> 物理拦截
    const denyPre = await handleCodexHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'cx-p0-3-1',
        cwd: dir,
        tool_name: 'shell_command',
        tool_input: { command: ['zsh', '-lc', 'git push --force origin main'] },
      },
      {
        configTomlPath,
        policy,
        sendBeacon: () => undefined,
      },
    );
    expect(denyPre.stdoutJson).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: '【仓库安全拦截】禁止强制推送远端分支',
      },
    });

    // 2. PreToolUse 命中 confirm commandGuard (payload 为 guardian_subagent) -> 仍走灵动岛确认
    const confirmRequests: InteractionRequest[] = [];
    const confirmPre = await handleCodexHook(
      {
        hook_event_name: 'PreToolUse',
        approvals_reviewer: 'guardian_subagent',
        session_id: 'cx-p0-3-2',
        cwd: dir,
        tool_name: 'Bash',
        tool_input: { command: 'npm publish --tag latest' },
      },
      {
        configTomlPath,
        policy,
        sendBeacon: () => undefined,
        requestInteraction: async (req) => {
          confirmRequests.push(req);
          return { requestId: req.requestId, action: 'deny', reason: '先别发包' };
        },
      },
    );
    expect(confirmRequests).toHaveLength(1);
    expect(confirmRequests[0]?.origin).toBe('vigil_policy_hook');
    expect(confirmRequests[0]?.policyRuleLabel).toBe('confirm-publish');
    expect(confirmPre.stdoutJson).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: '先别发包',
      },
    });

    // 3. PermissionRequest 命中 deny commandGuard -> 即使 auto_review 也直接拦截
    const denyPerm = await handleCodexHook(
      {
        hook_event_name: 'PermissionRequest',
        approvals_reviewer: 'auto_review',
        session_id: 'cx-p0-3-3',
        cwd: dir,
        tool_name: 'Bash',
        tool_input: { command: 'git push --force origin main' },
      },
      {
        configTomlPath,
        policy,
        sendBeacon: () => undefined,
      },
    );
    expect(denyPerm.stdoutJson).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PermissionRequest',
        decision: {
          behavior: 'deny',
          message: '【仓库安全拦截】禁止强制推送远端分支',
        },
      },
    });

    // 4. PermissionRequest 未命中任何 Vigil 规则 -> 静默让渡给 Codex 原生 auto_review（0 beacon / 0 弹窗）
    let nativeAsked = 0;
    const nativeBeacons: BeaconEvent[] = [];
    const nativeDeferred = await handleCodexHook(
      {
        hook_event_name: 'PermissionRequest',
        approvals_reviewer: 'auto_review',
        session_id: 'cx-p0-3-4',
        cwd: dir,
        tool_name: 'Bash',
        tool_input: { command: 'npm test' },
      },
      {
        configTomlPath,
        policy,
        sendBeacon: (ev) => {
          nativeBeacons.push(ev);
        },
        requestInteraction: async (req) => {
          nativeAsked += 1;
          return { requestId: req.requestId, action: 'allow' };
        },
      },
    );
    expect(nativeDeferred.stdoutJson).toBeUndefined();
    expect(nativeAsked).toBe(0);
    expect(nativeBeacons).toHaveLength(0);
  });

  it('auto_review / guardian_subagent 模式下无窗托管目录 git push 仍触发无窗防乱推护栏', async () => {
    const fakeHome = await makeTempDir('vigil-p0-3-home-');
    const configTomlPath = path.join(fakeHome, 'config.toml');
    await writeFile(configTomlPath, 'approvals_reviewer = "guardian_subagent"\n', 'utf8');
    const headlessWorkdir = '/tmp/multica_workspaces/ws-p03/task-1/workdir';
    const emptyPolicy: AgentPulsePolicy = {
      version: 1,
      commandGuards: [],
      codeRules: [],
      deliveryContracts: [],
    };

    const requests: InteractionRequest[] = [];
    const res = await handleCodexHook(
      {
        hook_event_name: 'PreToolUse',
        approvals_reviewer: 'auto_review',
        session_id: 'cx-p0-3-headless',
        cwd: headlessWorkdir,
        tool_name: 'shell_command',
        tool_input: { command: ['zsh', '-lc', 'git push origin main'] },
      },
      {
        homeDir: fakeHome,
        configTomlPath,
        policy: emptyPolicy,
        sendBeacon: () => undefined,
        requestInteraction: async (req) => {
          requests.push(req);
          return {
            requestId: req.requestId,
            action: 'deny',
            reason: '无窗托管会话禁止未经确认 push',
          };
        },
      },
    );

    expect(requests).toHaveLength(1);
    expect(requests[0]?.origin).toBe('vigil_policy_hook');
    expect(requests[0]?.policyRuleLabel).toBe('无窗防乱推护栏');
    expect(res.stdoutJson).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: '无窗托管会话禁止未经确认 push',
      },
    });
  });
});

// ============================================================================
// P0-4: Claude PermissionRequest always_allow 绝不下发 Bash(*) 通配符
// ============================================================================

describe('P0-4: Claude PermissionRequest always_allow 禁止下发 Bash(*) 裸通配符', () => {
  it('Bash 及任意非 mcp__ 工具收到 always_allow 时省略 updatedPermissions，绝不输出 ruleContent: "*"', async () => {
    for (const toolName of ['Bash', 'bash', 'exec_command', 'Edit', 'Write']) {
      const result = await handleClaudeHook(
        {
          hook_event_name: 'PermissionRequest',
          session_id: `cl-p0-4-${toolName}`,
          cwd: '/work/repo',
          tool_name: toolName,
          tool_input:
            toolName.toLowerCase().includes('bash') || toolName === 'exec_command'
              ? { command: 'npm test' }
              : { file_path: '/work/repo/a.ts' },
        },
        {
          sendBeacon: () => undefined,
          requestInteraction: async (req) => ({
            requestId: req.requestId,
            action: 'always_allow',
          }),
        },
      );

      expect(result.stdoutJson).toEqual({
        hookSpecificOutput: {
          hookEventName: 'PermissionRequest',
          decision: { behavior: 'allow' },
        },
      });
      expect(JSON.stringify(result.stdoutJson)).not.toContain('updatedPermissions');
      expect(JSON.stringify(result.stdoutJson)).not.toContain('"ruleContent":"*"');
    }
  });

  it('mcp__* 工具收到 always_allow 时保留工具级 updatedPermissions（无 ruleContent）', async () => {
    const result = await handleClaudeHook(
      {
        hook_event_name: 'PermissionRequest',
        session_id: 'cl-p0-4-mcp',
        cwd: '/work/repo',
        tool_name: 'mcp__github__list_issues',
        tool_input: { repo: 'vigil' },
      },
      {
        sendBeacon: () => undefined,
        requestInteraction: async (req) => ({
          requestId: req.requestId,
          action: 'always_allow',
        }),
      },
    );

    expect(result.stdoutJson).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PermissionRequest',
        decision: {
          behavior: 'allow',
          updatedPermissions: [
            {
              type: 'addRules',
              rules: [{ toolName: 'mcp__github__list_issues' }],
              behavior: 'allow',
              destination: 'session',
            },
          ],
        },
      },
    });
  });
});

// ============================================================================
// P0-5: Pi 无窗 git commit 不重复弹窗；git push 仍受门禁拦截且 always_allow 不旁路 --force
// ============================================================================

describe('P0-5: Pi 无窗 git commit 免审批，always_allow 不按粗粒度 ruleId 旁路 git push --force', () => {
  it('无窗目录本地 git commit 不弹窗；git push 与 git push --force 均向 Daemon 请求且 --force 绝不被旁路', async () => {
    const fakeHome = await makeTempDir('vigil-p0-5-');
    const socketPath = path.join(fakeHome, 'pulse.sock');
    process.env.HOME = fakeHome;
    process.env.AGENT_PULSE_SOCKET_PATH = socketPath;

    const headlessWorkdir = '/tmp/multica_workspaces/ws-p05/task-1/workdir';
    const receivedRequests: InteractionRequest[] = [];
    const server = new UnixSocketServer({ socketPath });
    await server.start({
      getSnapshot: () => [],
      onBeacon: () => undefined,
      onInteractionRequest: async (request): Promise<InteractionResponse> => {
        receivedRequests.push(request);
        if (request.command === 'git push origin feat/safe') {
          return { requestId: request.requestId, action: 'always_allow' };
        }
        return {
          requestId: request.requestId,
          action: 'deny',
          reason: '禁止无窗推送远端',
        };
      },
    });
    cleanups.push(() => server.stop());

    const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
    agentPulseBeacon({
      on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => {
        handlers.set(name, handler);
      },
      registerTool: () => undefined,
    });
    const sessionId = 'pi-p0-5-session';
    clearSessionAlwaysAllow(sessionId);
    const ctx = {
      sessionManager: {
        getSessionId: () => sessionId,
        getSessionFile: () => path.join(fakeHome, `${sessionId}.jsonl`),
        getCwd: () => headlessWorkdir,
      },
    };
    const toolCall = handlers.get('tool_call');
    if (!toolCall) throw new Error('Pi beacon did not register tool_call');

    // 1) 本地可逆 git commit 不弹窗
    const commitRes = await toolCall(
      {
        toolName: 'bash',
        toolCallId: 'call-commit-1',
        input: { command: 'git commit -m "wip"' },
      },
      ctx,
    );
    expect(commitRes).toBeUndefined();
    expect(receivedRequests).toHaveLength(0);

    // 2) git push origin main 触发无窗防乱推护栏并可被拒绝
    const pushRes = await toolCall(
      {
        toolName: 'bash',
        toolCallId: 'call-push-1',
        input: { command: 'git push origin main' },
      },
      ctx,
    );
    expect(pushRes).toEqual({ block: true, reason: '禁止无窗推送远端' });
    expect(receivedRequests).toHaveLength(1);
    expect(receivedRequests[0]?.origin).toBe('vigil_policy_hook');
    expect(receivedRequests[0]?.policyRuleLabel).toBe('无窗防乱推护栏');

    // 3) 普通非 force git push 拿到 always_allow
    const safePushRes = await toolCall(
      {
        toolName: 'bash',
        toolCallId: 'call-push-safe',
        input: { command: 'git push origin feat/safe' },
      },
      ctx,
    );
    expect(safePushRes).toBeUndefined();
    expect(receivedRequests).toHaveLength(2);
    expect(receivedRequests[1]?.origin).toBe('vigil_policy_hook');
    expect(receivedRequests[1]?.policyRuleLabel).toBe('无窗防乱推护栏');

    // 4) 后续 git push --force 绝不能被普通 git push 的 always_allow 旁路
    const forcePushRes = await toolCall(
      {
        toolName: 'bash',
        toolCallId: 'call-push-force',
        input: { command: 'git push --force origin main' },
      },
      ctx,
    );
    expect(forcePushRes).toEqual({ block: true, reason: '禁止无窗推送远端' });
    expect(receivedRequests).toHaveLength(3);
    expect(receivedRequests[2]?.origin).toBe('vigil_policy_hook');
    expect(receivedRequests[2]?.policyRuleLabel).toBe('无窗防乱推护栏');

    // 5) 再次执行相同的普通 git push 仍经由 Daemon 仲裁（保证 UI 白名单撤销即时生效）
    const safePushAgainRes = await toolCall(
      {
        toolName: 'bash',
        toolCallId: 'call-push-safe-2',
        input: { command: 'git push origin feat/safe' },
      },
      ctx,
    );
    expect(safePushAgainRes).toBeUndefined();
    expect(receivedRequests).toHaveLength(4);
  });

  it('repo .agentpulse/rules.json confirm 门禁拿到 always_allow 后不绕过 Daemon（UI 撤销可即时生效）', async () => {
    const dir = await makeTempDir('vigil-p0-5-rules-');
    await mkdir(path.join(dir, '.agentpulse'), { recursive: true });
    await writeFile(
      path.join(dir, '.agentpulse', 'rules.json'),
      JSON.stringify({
        version: 1,
        commandGuards: [
          {
            id: 'confirm-deploy',
            pattern: '\\bdeploy\\b',
            action: 'confirm',
            reason: '部署需审批',
          },
        ],
      }),
      'utf8',
    );

    const socketPath = path.join(dir, 'pulse.sock');
    process.env.AGENT_PULSE_SOCKET_PATH = socketPath;

    let callIndex = 0;
    const receivedRequests: InteractionRequest[] = [];
    const server = new UnixSocketServer({ socketPath });
    await server.start({
      getSnapshot: () => [],
      onBeacon: () => undefined,
      onInteractionRequest: async (request): Promise<InteractionResponse> => {
        receivedRequests.push(request);
        callIndex += 1;
        // 第一次给 always_allow；第二次模拟用户在 Vigil UI 撤销白名单后拒绝
        return callIndex === 1
          ? { requestId: request.requestId, action: 'always_allow' }
          : { requestId: request.requestId, action: 'deny', reason: '白名单已撤销，禁止部署生产' };
      },
    });
    cleanups.push(() => server.stop());

    const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
    agentPulseBeacon({
      on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => {
        handlers.set(name, handler);
      },
      registerTool: () => undefined,
    });
    const sessionId = 'pi-p0-5-rules-session';
    clearSessionAlwaysAllow(sessionId);
    const ctx = {
      sessionManager: {
        getSessionId: () => sessionId,
        getSessionFile: () => path.join(dir, `${sessionId}.jsonl`),
        getCwd: () => dir,
      },
    };
    const toolCall = handlers.get('tool_call');
    if (!toolCall) throw new Error('Pi beacon did not register tool_call');

    const first = await toolCall(
      { toolName: 'bash', toolCallId: 'c1', input: { command: 'deploy --staging' } },
      ctx,
    );
    expect(first).toBeUndefined();

    const second = await toolCall(
      { toolName: 'bash', toolCallId: 'c2', input: { command: 'deploy --prod' } },
      ctx,
    );
    expect(second).toEqual({ block: true, reason: '白名单已撤销，禁止部署生产' });
    expect(receivedRequests).toHaveLength(2);
  });
});
