import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import type { Server, Socket } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AgentPulsePolicy } from '@agentpulse/policy';

import { UnixSocketClient } from '../src/adapters/ipc/unix-socket-client.js';
import { UnixSocketServer } from '../src/adapters/ipc/unix-socket-server.js';
import { SqliteAssetWorkbenchAdapter } from '../src/adapters/smartflow/asset-workbench.js';
import {
  handleClaudeHook,
  installClaudeHook,
  isClaudeHookInstalled,
} from '../src/app/claude-hook.js';
import {
  handleCodexHook,
  installCodexHook,
  isCodexHookInstalled,
  unwrapCodexShellCommand,
} from '../src/app/codex-hook.js';
import {
  handleWorkBuddyHook,
  installWorkBuddyHook,
  isWorkBuddyHookInstalled,
} from '../src/app/workbuddy-hook.js';
import {
  handleDshHook,
  installDshHook,
  isDshHookInstalled,
} from '../src/app/dsh-hook.js';
import { setDangerousCommandGuardEnabledSync } from '../src/app/guard-config.js';
import {
  SourceRegistry,
  installPiBeaconFile,
  isPiBeaconInstalled,
  type WatchableIngestionPort,
} from '../src/app/daemon/source-registry.js';
import { LiveDaemon } from '../src/app/live-daemon.js';
import { SessionEngine } from '../src/domain/index.js';
import type {
  BeaconEvent,
  InteractionRequest,
  InteractionResponse,
  IpcServerMessage,
  L2DiagnosisRequest,
  LiveFactsBatch,
  SemanticAnnotation,
  SemanticDiagnoserPort,
} from '../src/ports/index.js';

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];
const servers: Server[] = [];
const sockets: Socket[] = [];

async function makeTempDir(prefix = 'vigil-hooks-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor<T>(
  probe: () => T | undefined | null | false,
  label: string,
  timeoutMs = 3000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const val = probe();
    if (val) return val;
    if (Date.now() > deadline) {
      throw new Error(`等待「${label}」超时（${timeoutMs}ms）`);
    }
    await delay(15);
  }
}

class NoopDiagnoser implements SemanticDiagnoserPort {
  readonly name = 'noop-diagnoser';
  async diagnose(request: L2DiagnosisRequest): Promise<SemanticAnnotation> {
    return {
      id: `noop:${request.sessionId}`,
      targetEpisodeId: request.episode.id,
      verdict: 'uncertain',
      confidence: 'low',
      citedFactIds: [],
      verificationStatus: 'degraded_offline',
      oneLineSummary: 'offline',
      createdAt: Date.now(),
    };
  }
}

class MockTailer implements WatchableIngestionPort {
  startCalls = 0;
  stopCalls = 0;
  watchedFiles: string[] = [];
  onBatch: ((batch: LiveFactsBatch) => void) | undefined;

  async start(onBatch: (batch: LiveFactsBatch) => void): Promise<void> {
    this.startCalls += 1;
    this.onBatch = onBatch;
  }

  async stop(): Promise<void> {
    this.stopCalls += 1;
    this.onBatch = undefined;
  }

  watchFile(filePath: string): void {
    this.watchedFiles.push(filePath);
  }

  emit(batch: LiveFactsBatch): void {
    this.onBatch?.(batch);
  }
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const fn of cleanups.splice(0).reverse()) {
    try {
      await fn();
    } catch {
      /* ignore */
    }
  }
  for (const sock of sockets.splice(0)) {
    try {
      sock.destroy();
    } catch {
      /* ignore */
    }
  }
  for (const srv of servers.splice(0)) {
    await new Promise<void>((resolve) => {
      try {
        srv.close(() => resolve());
      } catch {
        resolve();
      }
    });
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
});

// ============================================================================
// 1. claude-hook.ts
// ============================================================================

describe('claude-hook', () => {
  it('PermissionRequest 支持 allow 与 deny 决策并发送 ui_prompt_start/end beacon', async () => {
    const beacons: BeaconEvent[] = [];
    const requests: InteractionRequest[] = [];

    const allowResult = await handleClaudeHook(
      {
        hook_event_name: 'PermissionRequest',
        session_id: 'claude-sess-1',
        transcript_path: '/tmp/claude/sess-1.jsonl',
        cwd: '/work/demo-repo',
        tool_name: 'Edit',
        tool_input: { file_path: '/work/demo-repo/src/index.ts' },
      },
      {
        sendBeacon: (ev) => {
          beacons.push(ev);
        },
        requestInteraction: async (req) => {
          requests.push(req);
          return { requestId: req.requestId, action: 'allow' };
        },
      },
    );

    expect(beacons.map((b) => b.kind)).toEqual(['ui_prompt_start', 'ui_prompt_end']);
    expect(beacons[0]?.agentType).toBe('claude-code');
    expect(beacons[0]?.sessionPath).toBe('/tmp/claude/sess-1.jsonl');
    expect(requests).toHaveLength(1);
    expect(requests[0]?.kind).toBe('permission');
    expect(requests[0]?.command).toBe('/work/demo-repo/src/index.ts');
    expect(allowResult.stdoutJson).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PermissionRequest',
        decision: { behavior: 'allow' },
      },
    });

    const denyResult = await handleClaudeHook(
      {
        hook_event_name: 'PermissionRequest',
        session_id: 'claude-sess-1',
        cwd: '/work/demo-repo',
        tool_name: 'Write',
        tool_input: { file_path: '/work/demo-repo/.env' },
      },
      {
        sendBeacon: () => undefined,
        requestInteraction: async (req) => ({
          requestId: req.requestId,
          action: 'deny',
          reason: '不允许修改生产密钥文件',
        }),
      },
    );

    expect(denyResult.stdoutJson).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PermissionRequest',
        decision: {
          behavior: 'deny',
          message: '不允许修改生产密钥文件',
        },
      },
    });
  });

  it('AskUserQuestion 映射选项描述并还原原始 opt.label 到 updatedInput.answers（含 multiSelect 与 customText）', async () => {
    const requests: InteractionRequest[] = [];
    const toolInput = {
      questions: [
        {
          question: '选择目标部署环境？',
          multiSelect: false,
          options: [
            { label: 'Staging', description: '预发环境验证' },
            { label: 'Production', description: '线上发布' },
          ],
        },
        {
          question: '需要启用哪些检查？',
          multiSelect: true,
          options: [
            { label: 'Typecheck', description: 'TS 类型检查' },
            { label: 'UnitTests', description: 'Vitest 单测' },
          ],
        },
      ],
    };

    const result = await handleClaudeHook(
      {
        hook_event_name: 'PermissionRequest',
        session_id: 'claude-qa-1',
        cwd: '/work/demo-repo',
        tool_name: 'AskUserQuestion',
        tool_input: toolInput,
      },
      {
        sendBeacon: () => undefined,
        requestInteraction: async (req) => {
          requests.push(req);
          return {
            requestId: req.requestId,
            action: 'answer',
            answers: [
              { questionIndex: 0, selectedOptions: ['Staging — 预发环境验证'] },
              {
                questionIndex: 1,
                selectedOptions: ['Typecheck — TS 类型检查', 'UnitTests — Vitest 单测'],
                customText: '覆盖边界用例',
              },
            ],
          };
        },
      },
    );

    expect(requests[0]?.kind).toBe('question');
    expect(requests[0]?.questions).toEqual([
      {
        question: '选择目标部署环境？',
        options: ['Staging — 预发环境验证', 'Production — 线上发布'],
        isMultiSelect: false,
      },
      {
        question: '需要启用哪些检查？',
        options: ['Typecheck — TS 类型检查', 'UnitTests — Vitest 单测'],
        isMultiSelect: true,
      },
    ]);

    expect(result.stdoutJson).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PermissionRequest',
        decision: {
          behavior: 'allow',
          updatedInput: {
            ...toolInput,
            answers: {
              '选择目标部署环境？': 'Staging',
              '需要启用哪些检查？': 'Typecheck, UnitTests, 覆盖边界用例',
            },
          },
        },
      },
    });
  });

  it('PreToolUse 无 rules.json 命中时 0ms 放行，显式配置 commandGuards 时精确拦截/确认且离线回退空 stdout', async () => {
    const requested: InteractionRequest[] = [];
    const emptyDir = await makeTempDir('vigil-claude-policy-');
    const missingGlobalPolicy = path.join(emptyDir, 'missing-global-rules.json');
    const explicitPolicy: AgentPulsePolicy = {
      version: 1,
      commandGuards: [
        {
          id: 'confirm-rm',
          pattern: '\\brm\\s+-rf\\b',
          action: 'confirm',
          reason: '删除目录前需确认',
        },
        {
          id: 'deny-force-push',
          pattern: '\\bgit\\s+push\\b[^\\n]*--force\\b',
          action: 'deny',
          reason: '严禁强推远端分支',
        },
      ],
      codeRules: [],
      deliveryContracts: [],
    };

    // 无 rules.json 时，普通命令与高危命令均 0ms 放行（不触发 interaction）
    for (const command of ['npm run typecheck', 'rm -rf /tmp/foo', 'git push --force origin main']) {
      const fastRes = await handleClaudeHook(
        {
          hook_event_name: 'PreToolUse',
          session_id: 'c-1',
          cwd: emptyDir,
          tool_name: 'Bash',
          tool_input: { command },
        },
        {
          globalPolicyPath: missingGlobalPolicy,
          sendBeacon: () => undefined,
          requestInteraction: async (req) => {
            requested.push(req);
            return { requestId: req.requestId, action: 'allow' };
          },
        },
      );
      expect(fastRes.stdoutJson).toBeUndefined();
    }
    expect(requested).toHaveLength(0);

    // 显式 commandGuards action=deny：直接拒绝且不发 interaction_request
    const guardDeny = await handleClaudeHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'c-1',
        cwd: emptyDir,
        tool_name: 'Bash',
        tool_input: { command: 'git push --force origin main' },
      },
      {
        policy: explicitPolicy,
        sendBeacon: () => undefined,
        requestInteraction: async (req) => {
          requested.push(req);
          return { requestId: req.requestId, action: 'allow' };
        },
      },
    );
    expect(requested).toHaveLength(0);
    expect(guardDeny.stdoutJson).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: '【仓库红线拦截 · deny-force-push】严禁强推远端分支',
      },
    });

    // 显式 commandGuards action=confirm：触发灵动岛确认并透传 allow / deny
    const guardAllow = await handleClaudeHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'c-1',
        cwd: emptyDir,
        tool_name: 'Bash',
        tool_input: { command: 'rm -rf /tmp/foo' },
      },
      {
        policy: explicitPolicy,
        sendBeacon: () => undefined,
        requestInteraction: async (req) => {
          requested.push(req);
          return { requestId: req.requestId, action: 'allow' };
        },
      },
    );
    expect(requested).toHaveLength(1);
    expect(requested[0]?.reason).toBe('【仓库门禁 · confirm-rm】删除目录前需确认');
    expect(guardAllow.stdoutJson).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'allow',
      },
    });

    const guardConfirmDeny = await handleClaudeHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'c-1',
        cwd: emptyDir,
        tool_name: 'Bash',
        tool_input: { command: 'rm -rf /tmp/foo' },
      },
      {
        policy: explicitPolicy,
        sendBeacon: () => undefined,
        requestInteraction: async (req) => ({
          requestId: req.requestId,
          action: 'deny',
          reason: '拒绝清理临时目录',
        }),
      },
    );
    expect(guardConfirmDeny.stdoutJson).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: '拒绝清理临时目录',
      },
    });

    // 离线 fallback_native：stdoutJson 必须为 undefined（空 stdout 退回原生）
    const offlineFallback = await handleClaudeHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'c-1',
        cwd: emptyDir,
        tool_name: 'Bash',
        tool_input: { command: 'rm -rf /tmp/foo' },
      },
      {
        policy: explicitPolicy,
        socketPath: '/tmp/nonexistent-vigil-test-socket.sock',
        sendBeacon: () => undefined,
      },
    );
    expect(offlineFallback.stdoutJson).toBeUndefined();
  });

  it('内置 dangerousCommandGuardEnabled 开启时覆盖 Claude Code / WorkBuddy / DeepSeek Harness 并豁免 /tmp 清理', async () => {
    const dir = await makeTempDir();
    const guardConfigPath = path.join(dir, 'guard-config.json');
    const emptyPolicy: AgentPulsePolicy = {
      version: 1,
      commandGuards: [],
      codeRules: [],
      deliveryContracts: [],
    };

    const requests: InteractionRequest[] = [];
    const reqAllow = async (req: InteractionRequest): Promise<InteractionResponse> => {
      requests.push(req);
      return { requestId: req.requestId, action: 'allow' };
    };

    // 1. 未开启时（guardConfigPath 缺失或显式 false），不弹窗直接放行
    for (const handler of [handleClaudeHook, handleWorkBuddyHook, handleDshHook]) {
      const offRes = await handler(
        {
          hook_event_name: 'PreToolUse',
          session_id: 'guard-off',
          cwd: dir,
          tool_name: 'Bash',
          tool_input: { command: 'rm -rf ./src' },
        },
        {
          homeDir: dir,
          guardConfigPath,
          policy: emptyPolicy,
          sendBeacon: () => undefined,
          requestInteraction: reqAllow,
        },
      );
      expect(offRes.stdoutJson).toBeUndefined();
    }
    expect(requests).toHaveLength(0);

    // 2. 通过 guard-config.json 开启开关
    setDangerousCommandGuardEnabledSync(true, { configPath: guardConfigPath });

    // 安全 /tmp 清理零阻塞豁免
    for (const handler of [handleClaudeHook, handleWorkBuddyHook, handleDshHook]) {
      const safeRes = await handler(
        {
          hook_event_name: 'PreToolUse',
          session_id: 'guard-tmp',
          cwd: dir,
          tool_name: 'Bash',
          tool_input: { command: 'rm -rf /tmp/vigil-test-dir' },
        },
        {
          homeDir: dir,
          guardConfigPath,
          policy: emptyPolicy,
          sendBeacon: () => undefined,
          requestInteraction: reqAllow,
        },
      );
      expect(safeRes.stdoutJson).toBeUndefined();
    }
    expect(requests).toHaveLength(0);

    // 3. Claude Code：rm -rf ./src 弹窗放行 / 拒绝
    const claudeAllow = await handleClaudeHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'guard-cl',
        cwd: dir,
        tool_name: 'Bash',
        tool_input: { command: 'rm -rf ./src' },
      },
      {
        homeDir: dir,
        guardConfigPath,
        policy: emptyPolicy,
        sendBeacon: () => undefined,
        requestInteraction: reqAllow,
      },
    );
    expect(claudeAllow.stdoutJson).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'allow',
      },
    });
    expect(requests[0]).toMatchObject({
      agentType: 'claude-code',
      origin: 'vigil_policy_hook',
      presentationMode: 'policy_gate',
      policyRuleLabel: '内置高危命令门禁',
      reason: 'Vigil 高危拦截（非宿主原生弹窗）',
      command: 'rm -rf ./src',
    });

    const claudeDeny = await handleClaudeHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'guard-cl',
        cwd: dir,
        tool_name: 'Bash',
        tool_input: { command: 'git push -f origin main' },
      },
      {
        homeDir: dir,
        guardConfigPath,
        policy: emptyPolicy,
        sendBeacon: () => undefined,
        requestInteraction: async (req) => ({
          requestId: req.requestId,
          action: 'deny',
          reason: '禁止强推',
        }),
      },
    );
    expect(claudeDeny.stdoutJson).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: '禁止强推',
      },
    });

    // 4. WorkBuddy & DeepSeek Harness：同样走高危拦截并带各自 agentType
    const wbAllow = await handleWorkBuddyHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'guard-wb',
        cwd: dir,
        tool_name: 'bash',
        tool_input: { cmd: 'git push -f origin main' },
      },
      {
        homeDir: dir,
        guardConfigPath,
        policy: emptyPolicy,
        sendBeacon: () => undefined,
        requestInteraction: reqAllow,
      },
    );
    expect(wbAllow.stdoutJson).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'allow',
      },
    });
    expect(requests[1]).toMatchObject({
      agentType: 'workbuddy',
      origin: 'vigil_policy_hook',
      policyRuleLabel: '内置高危命令门禁',
    });

    const dshDeny = await handleDshHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'guard-dsh',
        cwd: dir,
        tool_name: 'bash',
        tool_input: { command: 'rm -rf ./src' },
      },
      {
        homeDir: dir,
        guardConfigPath,
        policy: emptyPolicy,
        sendBeacon: () => undefined,
        requestInteraction: async (req) => {
          requests.push(req);
          return { requestId: req.requestId, action: 'deny', reason: 'DSH 拒绝删除' };
        },
      },
    );
    expect(dshDeny.stdoutJson).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: 'DSH 拒绝删除',
      },
    });
    expect(requests[2]).toMatchObject({
      agentType: 'dsh',
      origin: 'vigil_policy_hook',
      policyRuleLabel: '内置高危命令门禁',
    });

    // 显式 dangerousCommandGuardEnabled: false 覆盖配置文件
    const explicitOff = await handleClaudeHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'guard-explicit-off',
        cwd: dir,
        tool_name: 'Bash',
        tool_input: { command: 'rm -rf ./src' },
      },
      {
        homeDir: dir,
        guardConfigPath,
        dangerousCommandGuardEnabled: false,
        policy: emptyPolicy,
        sendBeacon: () => undefined,
        requestInteraction: reqAllow,
      },
    );
    expect(explicitOff.stdoutJson).toBeUndefined();
    expect(requests).toHaveLength(3);
  });

  it('非阻塞生命周期事件完整映射为 BeaconEvent 且真实 socket 失败快速不挂死', async () => {
    const dir = await makeTempDir();
    const sockPath = path.join(dir, 'beacon.sock');
    const received: BeaconEvent[] = [];

    const srv = createServer((socket) => {
      sockets.push(socket);
      socket.setEncoding('utf8');
      let buf = '';
      socket.on('data', (chunk: string) => {
        buf += chunk;
        for (const line of buf.split('\n')) {
          if (!line.trim()) continue;
          const msg = JSON.parse(line) as { type?: string; event?: BeaconEvent };
          if (msg.type === 'beacon' && msg.event !== undefined) {
            received.push(msg.event);
          }
        }
      });
    });
    await new Promise<void>((resolve) => srv.listen(sockPath, resolve));
    servers.push(srv);

    const events = [
      { hook_event_name: 'SessionStart', session_id: 's1', transcript_path: '/tmp/s1.jsonl', cwd: '/repo' },
      { hook_event_name: 'UserPromptSubmit', session_id: 's1', cwd: '/repo' },
      { hook_event_name: 'PostToolUse', session_id: 's1', tool_name: 'Read', tool_use_id: 't1', tool_input: { file_path: '/repo/a.ts' } },
      { hook_event_name: 'PostToolUseFailure', session_id: 's1', tool_name: 'Bash', tool_use_id: 't2', tool_input: { command: 'exit 1' } },
      { hook_event_name: 'PreCompact', session_id: 's1' },
      { hook_event_name: 'Stop', session_id: 's1', stop_reason: 'end_turn' },
      { hook_event_name: 'SessionEnd', session_id: 's1' },
    ];

    for (const ev of events) {
      const res = await handleClaudeHook(ev, { socketPath: sockPath });
      expect(res.stdoutJson).toBeUndefined();
    }

    await waitFor(() => received.length === events.length, 'Claude beacons');
    expect(received.map((e) => e.kind)).toEqual([
      'session_start',
      'user_prompt_submit',
      'tool_end',
      'tool_end',
      'compact_start',
      'agent_settled',
      'session_end',
    ]);
    expect(received[0]?.sessionPath).toBe('/tmp/s1.jsonl');
    expect(received[3]?.isError).toBe(true);
    expect(received[5]?.stopReason).toBe('end_turn');
  });

  it('installClaudeHook 与 uninstall 幂等且完整保留既有 settings 与第三方 hooks', async () => {
    const dir = await makeTempDir();
    const settingsPath = path.join(dir, 'settings.json');
    const cliDistPath = '/opt/vigil/dist/app/cli.js';

    const existing = {
      model: 'claude-sonnet-4-5',
      env: { FOO: 'bar' },
      hooks: {
        PreToolUse: [
          {
            matcher: 'Edit',
            hooks: [{ type: 'command', command: 'echo third-party-lint', timeout: 10 }],
          },
        ],
      },
    };
    await writeFile(settingsPath, `${JSON.stringify(existing, null, 2)}\n`, 'utf8');

    expect(isClaudeHookInstalled({ settingsPath })).toBe(false);

    const first = await installClaudeHook({ settingsPath, cliDistPath });
    expect(first.installed).toBe(true);
    expect(first.changed).toBe(true);
    expect(isClaudeHookInstalled({ settingsPath })).toBe(true);

    // 幂等重装
    const second = await installClaudeHook({ settingsPath, cliDistPath });
    expect(second.installed).toBe(true);
    expect(second.changed).toBe(false);

    const installedDoc = JSON.parse(await readFile(settingsPath, 'utf8')) as {
      model: string;
      env: Record<string, string>;
      hooks: Record<string, Array<{ matcher?: string; hooks: Array<{ command: string }> }>>;
    };
    expect(installedDoc.model).toBe('claude-sonnet-4-5');
    expect(installedDoc.env).toEqual({ FOO: 'bar' });
    expect(installedDoc.hooks.PreToolUse).toHaveLength(2);
    expect(installedDoc.hooks.PreToolUse?.[0]?.hooks[0]?.command).toBe('echo third-party-lint');
    expect(installedDoc.hooks.PermissionRequest?.[0]?.hooks[0]?.command).toContain('hook claude');

    // 卸载仅删除 Vigil 条目，保留第三方
    const removed = await installClaudeHook({ settingsPath, cliDistPath, uninstall: true });
    expect(removed.installed).toBe(false);
    expect(removed.changed).toBe(true);
    expect(isClaudeHookInstalled({ settingsPath })).toBe(false);

    const afterUninstall = JSON.parse(await readFile(settingsPath, 'utf8')) as typeof installedDoc;
    expect(afterUninstall.hooks.PreToolUse).toHaveLength(1);
    expect(afterUninstall.hooks.PreToolUse?.[0]?.hooks[0]?.command).toBe('echo third-party-lint');
    expect(afterUninstall.hooks.PermissionRequest).toBeUndefined();
  });
});

// ============================================================================
// 2. codex-hook.ts
// ============================================================================

describe('codex-hook', () => {
  it('unwrapCodexShellCommand 正确解包 [zsh, -lc, cmd] 数组与字符串参数', () => {
    expect(
      unwrapCodexShellCommand({ command: ['zsh', '-lc', 'rm -rf /tmp/foo'] }),
    ).toBe('rm -rf /tmp/foo');
    expect(
      unwrapCodexShellCommand({ command: ['/bin/bash', '-c', 'git status'] }),
    ).toBe('git status');
    expect(unwrapCodexShellCommand({ command: 'ls -la' })).toBe('ls -la');
  });

  it('PreToolUse 无 rules.json 时 0ms 放行；命中显式 commandGuards 时解包 zsh -lc 并走确认/拦截，离线回退空 stdout', async () => {
    const requests: InteractionRequest[] = [];
    const emptyDir = await makeTempDir('vigil-codex-policy-');
    const missingGlobalPolicy = path.join(emptyDir, 'missing-global-rules.json');
    const explicitPolicy: AgentPulsePolicy = {
      version: 1,
      commandGuards: [
        {
          id: 'confirm-rm',
          pattern: '\\brm\\s+-rf\\b',
          action: 'confirm',
          reason: '删除目录前需确认',
        },
        {
          id: 'deny-force-push',
          pattern: '\\bgit\\s+push\\b[^\\n]*--force\\b',
          action: 'deny',
          reason: '严禁强推远端分支',
        },
      ],
      codeRules: [],
      deliveryContracts: [],
    };

    // 无 rules.json 时，即使 rm -rf / git push --force 也 0ms 放行
    for (const cmd of ['rm -rf /tmp/foo', 'git push --force origin main']) {
      const fast = await handleCodexHook(
        {
          hook_event_name: 'PreToolUse',
          session_id: 'codex-1',
          cwd: emptyDir,
          tool_name: 'Bash',
          tool_input: { command: ['zsh', '-lc', cmd] },
        },
        {
          globalPolicyPath: missingGlobalPolicy,
          sendBeacon: () => undefined,
          requestInteraction: async (req) => {
            requests.push(req);
            return { requestId: req.requestId, action: 'allow' };
          },
        },
      );
      expect(fast.stdoutJson).toBeUndefined();
    }
    expect(requests).toHaveLength(0);

    // 显式 commandGuards action=deny：直接拒绝且不发 interaction_request
    const deniedByRule = await handleCodexHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'codex-1',
        cwd: emptyDir,
        tool_name: 'Bash',
        tool_input: { command: ['zsh', '-lc', 'git push --force origin main'] },
      },
      {
        policy: explicitPolicy,
        sendBeacon: () => undefined,
        requestInteraction: async (req) => {
          requests.push(req);
          return { requestId: req.requestId, action: 'allow' };
        },
      },
    );
    expect(requests).toHaveLength(0);
    expect(deniedByRule.stdoutJson).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: '【仓库红线拦截 · deny-force-push】严禁强推远端分支',
      },
    });

    // 显式 commandGuards action=confirm：解包 zsh -lc 并走灵动岛确认
    const res = await handleCodexHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'codex-1',
        transcript_path: '/tmp/codex/rollout-1.jsonl',
        cwd: emptyDir,
        tool_name: 'Bash',
        tool_input: { command: ['zsh', '-lc', 'rm -rf /tmp/foo'] },
      },
      {
        policy: explicitPolicy,
        sendBeacon: () => undefined,
        requestInteraction: async (req) => {
          requests.push(req);
          return { requestId: req.requestId, action: 'deny', reason: '禁止删除临时目录' };
        },
      },
    );

    expect(requests).toHaveLength(1);
    expect(requests[0]?.agentType).toBe('codex');
    expect(requests[0]?.command).toBe('rm -rf /tmp/foo');
    expect(res.stdoutJson).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: '禁止删除临时目录',
      },
    });

    const allowRes = await handleCodexHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'codex-1',
        cwd: emptyDir,
        tool_name: 'Bash',
        tool_input: { command: ['zsh', '-lc', 'rm -rf /tmp/foo'] },
      },
      {
        policy: explicitPolicy,
        sendBeacon: () => undefined,
        requestInteraction: async (req) => ({ requestId: req.requestId, action: 'allow' }),
      },
    );
    expect(allowRes.stdoutJson).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'allow',
      },
    });

    // 离线退回空 stdout
    const offline = await handleCodexHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'codex-1',
        cwd: emptyDir,
        tool_name: 'shell_command',
        tool_input: { command: ['zsh', '-lc', 'rm -rf /tmp/foo'] },
      },
      {
        policy: explicitPolicy,
        socketPath: '/tmp/nonexistent-codex-vigil.sock',
        sendBeacon: () => undefined,
      },
    );
    expect(offline.stdoutJson).toBeUndefined();
  });

  it('PermissionRequest 支持全部工具审批与 request_user_input 问答回传', async () => {
    const permRes = await handleCodexHook(
      {
        hook_event_name: 'PermissionRequest',
        session_id: 'codex-2',
        cwd: '/work/app',
        tool_name: 'apply_patch',
        tool_input: { file_path: '/work/app/README.md' },
      },
      {
        sendBeacon: () => undefined,
        requestInteraction: async (req) => ({ requestId: req.requestId, action: 'allow' }),
      },
    );
    expect(permRes.stdoutJson).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PermissionRequest',
        decision: { behavior: 'allow' },
      },
    });

    const qaRes = await handleCodexHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'codex-2',
        cwd: '/work/app',
        tool_name: 'request_user_input',
        tool_input: {
          questions: [
            {
              question: '要保留旧兼容层吗？',
              options: [
                { label: '保留', description: '平滑迁移' },
                { label: '删除', description: '彻底清理' },
              ],
            },
          ],
        },
      },
      {
        sendBeacon: () => undefined,
        requestInteraction: async (req) => ({
          requestId: req.requestId,
          action: 'answer',
          answers: [{ questionIndex: 0, selectedOptions: ['保留 — 平滑迁移'] }],
        }),
      },
    );

    const hookOut = qaRes.stdoutJson?.hookSpecificOutput as {
      hookEventName: string;
      permissionDecision: string;
      permissionDecisionReason: string;
    };
    expect(hookOut.hookEventName).toBe('PreToolUse');
    expect(hookOut.permissionDecision).toBe('deny');
    expect(hookOut.permissionDecisionReason).toContain('要保留旧兼容层吗？');
    expect(hookOut.permissionDecisionReason).toContain('保留 — 平滑迁移');
  });

  it('Codex PreToolUse 支持 dangerousCommandGuardEnabled（含 auto_review / 无窗会话、always_allow 不写规则、/tmp 豁免）', async () => {
    const dir = await makeTempDir();
    const guardConfigPath = path.join(dir, 'guard-config.json');
    const rulesPath = path.join(dir, 'rules', 'vigil.rules');
    const configTomlPath = path.join(dir, 'config.toml');
    await writeFile(configTomlPath, 'approvals_reviewer = "auto_review"\n', 'utf8');
    const emptyPolicy: AgentPulsePolicy = {
      version: 1,
      commandGuards: [],
      codeRules: [],
      deliveryContracts: [],
    };

    const requests: InteractionRequest[] = [];
    // 1. 未开启时直通
    const offRes = await handleCodexHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'cx-guard-off',
        cwd: dir,
        tool_name: 'shell_command',
        tool_input: { command: ['zsh', '-lc', 'rm -rf ./src'] },
      },
      {
        homeDir: dir,
        guardConfigPath,
        configTomlPath,
        rulesPath,
        policy: emptyPolicy,
        sendBeacon: () => undefined,
        requestInteraction: async (req) => {
          requests.push(req);
          return { requestId: req.requestId, action: 'allow' };
        },
      },
    );
    expect(offRes.stdoutJson).toBeUndefined();
    expect(requests).toHaveLength(0);

    // 2. 开启后：/tmp 豁免、高危命令在 auto_review + Multica 无窗下仍拦截
    setDangerousCommandGuardEnabledSync(true, { configPath: guardConfigPath });

    const safeTempRes = await handleCodexHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'cx-guard-tmp',
        cwd: dir,
        tool_name: 'shell_command',
        tool_input: { command: ['zsh', '-lc', 'rm -rf /tmp/foo'] },
      },
      {
        homeDir: dir,
        guardConfigPath,
        configTomlPath,
        rulesPath,
        policy: emptyPolicy,
        sendBeacon: () => undefined,
        requestInteraction: async (req) => {
          requests.push(req);
          return { requestId: req.requestId, action: 'allow' };
        },
      },
    );
    expect(safeTempRes.stdoutJson).toBeUndefined();
    expect(requests).toHaveLength(0);

    const headlessWorkdir = '/tmp/multica_workspaces/ws-guard/task-1/workdir';
    const dangerDeny = await handleCodexHook(
      {
        hook_event_name: 'PreToolUse',
        approvals_reviewer: 'auto_review',
        session_id: 'cx-guard-deny',
        cwd: headlessWorkdir,
        tool_name: 'shell_command',
        tool_input: { command: ['zsh', '-lc', 'rm -rf ./src'] },
      },
      {
        homeDir: dir,
        guardConfigPath,
        configTomlPath,
        rulesPath,
        policy: emptyPolicy,
        sendBeacon: () => undefined,
        requestInteraction: async (req) => {
          requests.push(req);
          return { requestId: req.requestId, action: 'deny', reason: '禁止删除 src' };
        },
      },
    );
    expect(dangerDeny.stdoutJson).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: '禁止删除 src',
      },
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      agentType: 'codex',
      origin: 'vigil_policy_hook',
      presentationMode: 'policy_gate',
      policyRuleLabel: '内置高危命令门禁',
      reason: 'Vigil 高危拦截（非宿主原生弹窗）',
      command: 'rm -rf ./src',
    });

    // 3. always_allow 放行 sudo ls，但绝不写入 Codex prefix_rule 持久化文件
    const sudoAlwaysAllow = await handleCodexHook(
      {
        hook_event_name: 'PreToolUse',
        approvals_reviewer: 'guardian_subagent',
        session_id: 'cx-guard-allow',
        cwd: dir,
        tool_name: 'shell_command',
        tool_input: { command: ['zsh', '-lc', 'sudo ls'] },
      },
      {
        homeDir: dir,
        guardConfigPath,
        configTomlPath,
        rulesPath,
        policy: emptyPolicy,
        sendBeacon: () => undefined,
        requestInteraction: async (req) => {
          requests.push(req);
          return { requestId: req.requestId, action: 'always_allow' };
        },
      },
    );
    expect(sudoAlwaysAllow.stdoutJson).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'allow',
      },
    });
    expect(requests).toHaveLength(2);
    expect(existsSync(rulesPath)).toBe(false);
  });

  it('installCodexHook 与 uninstall 幂等且保留第三方 hooks', async () => {
    const dir = await makeTempDir();
    const hooksPath = path.join(dir, 'hooks.json');
    const cliDistPath = '/opt/vigil/dist/app/cli.js';

    await writeFile(
      hooksPath,
      JSON.stringify(
        {
          hooks: {
            Stop: [{ hooks: [{ type: 'command', command: 'notify-send done' }] }],
          },
        },
        null,
        2,
      ),
      'utf8',
    );

    expect(isCodexHookInstalled({ hooksPath })).toBe(false);
    const installed = await installCodexHook({ hooksPath, cliDistPath });
    expect(installed.installed).toBe(true);
    expect(installed.changed).toBe(true);
    expect(isCodexHookInstalled({ hooksPath })).toBe(true);

    const second = await installCodexHook({ hooksPath, cliDistPath });
    expect(second.changed).toBe(false);

    const removed = await installCodexHook({ hooksPath, cliDistPath, uninstall: true });
    expect(removed.installed).toBe(false);
    expect(removed.changed).toBe(true);

    const after = JSON.parse(await readFile(hooksPath, 'utf8')) as {
      hooks: { Stop?: Array<{ hooks: Array<{ command: string }> }>; PreToolUse?: unknown };
    };
    expect(after.hooks.Stop).toHaveLength(1);
    expect(after.hooks.Stop?.[0]?.hooks[0]?.command).toBe('notify-send done');
    expect(after.hooks.PreToolUse).toBeUndefined();
  });
});

// ============================================================================
// 3. source-registry + unix-socket-server + live-daemon + asset-workbench
// ============================================================================

describe('source-registry, IPC source_control & asset-workbench', () => {
  it('SourceRegistry 探测六源状态、持久化 set_monitoring、路由 watchFile 并触发清理', async () => {
    const home = await makeTempDir('vigil-home-');
    const stateDir = path.join(home, '.agentpulse');
    await mkdir(path.join(home, '.pi', 'agent', 'extensions'), { recursive: true });
    await mkdir(path.join(home, '.claude'), { recursive: true });
    await mkdir(path.join(home, '.codex'), { recursive: true });
    await mkdir(path.join(home, '.workbuddy'), { recursive: true });
    await mkdir(path.join(home, '.dsh'), { recursive: true });
    // 不创建 .gemini/antigravity -> detectedOnDisk 应为 false（除非磁盘真的有，但传入了隔离的 home/antigravityRoot）

    const piBeaconTargetPath = path.join(
      home,
      '.pi',
      'agent',
      'extensions',
      'agent-pulse-beacon.ts',
    );
    await writeFile(piBeaconTargetPath, '// beacon', 'utf8');

    const claudeSettingsPath = path.join(home, '.claude', 'settings.json');
    await installClaudeHook({ settingsPath: claudeSettingsPath, cliDistPath: '/opt/cli.js' });

    const piTailer = new MockTailer();
    const agyTailer = new MockTailer();
    const claudeTailer = new MockTailer();
    const codexTailer = new MockTailer();
    const workBuddyTailer = new MockTailer();
    const dshTailer = new MockTailer();
    const disabledEvents: string[] = [];

    const registry = new SourceRegistry({
      tailers: {
        pi: piTailer,
        antigravity: agyTailer,
        'claude-code': claudeTailer,
        codex: codexTailer,
        workbuddy: workBuddyTailer,
        dsh: dshTailer,
      },
      homeDir: home,
      stateDir,
      piDir: path.join(home, '.pi'),
      antigravityRoot: path.join(home, '.gemini', 'antigravity'),
      claudeRoot: path.join(home, '.claude'),
      codexRoot: path.join(home, '.codex'),
      workBuddyRoot: path.join(home, '.workbuddy'),
      dshRoot: path.join(home, '.dsh'),
      piBeaconTargetPath,
      agyHooksJsonPath: path.join(home, '.gemini', 'config', 'hooks.json'),
      claudeSettingsPath,
      codexHooksPath: path.join(home, '.codex', 'hooks.json'),
      workBuddySettingsPath: path.join(home, '.workbuddy', 'settings.json'),
      dshHooksPath: path.join(home, '.dsh', 'hooks.json'),
      cliDistPath: '/opt/cli.js',
      onSourceDisabled: (id) => disabledEvents.push(id),
    });

    await registry.start(() => undefined);
    expect(piTailer.startCalls).toBe(1);
    expect(agyTailer.startCalls).toBe(1);
    expect(claudeTailer.startCalls).toBe(1);
    expect(codexTailer.startCalls).toBe(1);
    expect(workBuddyTailer.startCalls).toBe(1);
    expect(dshTailer.startCalls).toBe(1);

    // watchFile 路径路由
    await registry.watchFile(path.join(home, '.codex', 'sessions', 'rollout-1.jsonl'));
    await registry.watchFile(path.join(home, '.claude', 'projects', 'p1', 's1.jsonl'));
    await registry.watchFile(path.join(home, '.workbuddy', 'projects', 'p1', 's1.jsonl'));
    await registry.watchFile(path.join(home, '.dsh', 'sessions', 'ws', 's1', 'session.jsonl'));
    await registry.watchFile(path.join(home, '.pi', 'agent', 'sessions', 'p1', 's1.jsonl'));
    expect(codexTailer.watchedFiles).toHaveLength(1);
    expect(claudeTailer.watchedFiles).toHaveLength(1);
    expect(workBuddyTailer.watchedFiles).toHaveLength(1);
    expect(dshTailer.watchedFiles).toHaveLength(1);
    expect(piTailer.watchedFiles).toHaveLength(1);

    const statusesBefore = registry.getStatuses(
      new Map([
        ['pi', 2],
        ['claude-code', 1],
        ['workbuddy', 3],
      ]),
    );
    const byId = new Map(statusesBefore.map((s) => [s.id, s]));
    expect(byId.get('pi')?.detectedOnDisk).toBe(true);
    expect(byId.get('pi')?.hookInstalled).toBe(true);
    expect(byId.get('pi')?.activeSessionCount).toBe(2);
    expect(byId.get('antigravity')?.detectedOnDisk).toBe(false);
    expect(byId.get('antigravity')?.hookInstalled).toBe(false);
    expect(byId.get('claude-code')?.hookInstalled).toBe(true);
    expect(byId.get('codex')?.hookInstalled).toBe(false);
    expect(byId.get('workbuddy')?.detectedOnDisk).toBe(true);
    expect(byId.get('workbuddy')?.hookInstalled).toBe(false);
    expect(byId.get('workbuddy')?.activeSessionCount).toBe(3);

    // 关闭 codex 监听 -> 停止 codexTailer、回调 onSourceDisabled、持久化到 sources.json
    const disableRes = await registry.applyControl({
      sourceId: 'codex',
      op: 'set_monitoring',
      enabled: false,
    });
    expect(disableRes.ok).toBe(true);
    expect(codexTailer.stopCalls).toBe(1);
    expect(disabledEvents).toEqual(['codex']);
    expect(registry.isMonitoringEnabled('codex')).toBe(false);

    const persisted = JSON.parse(
      await readFile(path.join(stateDir, 'sources.json'), 'utf8'),
    ) as Record<string, { monitoringEnabled: boolean }>;
    expect(persisted.codex?.monitoringEnabled).toBe(false);
    expect(persisted.pi?.monitoringEnabled).toBe(true);

    // 重新开启 codex -> 重新 start codexTailer
    const enableRes = await registry.applyControl({
      sourceId: 'codex',
      op: 'set_monitoring',
      enabled: true,
    });
    expect(enableRes.ok).toBe(true);
    expect(codexTailer.startCalls).toBe(2);

    // 通过 applyControl 安装 & 卸载 codex hook
    const installRes = await registry.applyControl({
      sourceId: 'codex',
      op: 'install_hook',
    });
    expect(installRes.ok).toBe(true);
    expect(isCodexHookInstalled({ hooksPath: path.join(home, '.codex', 'hooks.json') })).toBe(true);

    const uninstallRes = await registry.applyControl({
      sourceId: 'codex',
      op: 'uninstall_hook',
    });
    expect(uninstallRes.ok).toBe(true);
    expect(isCodexHookInstalled({ hooksPath: path.join(home, '.codex', 'hooks.json') })).toBe(false);

    // 通过 applyControl 安装 & 卸载 workbuddy hook
    const installWb = await registry.applyControl({
      sourceId: 'workbuddy',
      op: 'install_hook',
    });
    expect(installWb.ok).toBe(true);
    expect(
      isWorkBuddyHookInstalled({ settingsPath: path.join(home, '.workbuddy', 'settings.json') }),
    ).toBe(true);
    const uninstallWb = await registry.applyControl({
      sourceId: 'workbuddy',
      op: 'uninstall_hook',
    });
    expect(uninstallWb.ok).toBe(true);
    expect(
      isWorkBuddyHookInstalled({ settingsPath: path.join(home, '.workbuddy', 'settings.json') }),
    ).toBe(false);

    // 通过 applyControl 安装 & 卸载 dsh hook
    const installDsh = await registry.applyControl({
      sourceId: 'dsh',
      op: 'install_hook',
    });
    expect(installDsh.ok).toBe(true);
    expect(
      isDshHookInstalled({ hooksPath: path.join(home, '.dsh', 'hooks.json') }),
    ).toBe(true);
    const uninstallDsh = await registry.applyControl({
      sourceId: 'dsh',
      op: 'uninstall_hook',
    });
    expect(uninstallDsh.ok).toBe(true);
    expect(
      isDshHookInstalled({ hooksPath: path.join(home, '.dsh', 'hooks.json') }),
    ).toBe(false);

    await registry.stop();
  });

  it('LiveDaemon + UnixSocketServer 完整跑通 snapshot.agentSources、source_control 往返与会话清理', async () => {
    const home = await makeTempDir('vigil-ipc-');
    const stateDir = path.join(home, '.agentpulse');
    const socketPath = path.join(home, 'pulse.sock');
    const claudeTailer = new MockTailer();
    const codexTailer = new MockTailer();

    let daemon!: LiveDaemon;
    const registry = new SourceRegistry({
      tailers: {
        pi: new MockTailer(),
        antigravity: new MockTailer(),
        'claude-code': claudeTailer,
        codex: codexTailer,
        workbuddy: new MockTailer(),
      },
      homeDir: home,
      stateDir,
      piDir: path.join(home, '.pi'),
      antigravityRoot: path.join(home, '.gemini', 'antigravity'),
      claudeRoot: path.join(home, '.claude'),
      codexRoot: path.join(home, '.codex'),
      workBuddyRoot: path.join(home, '.workbuddy'),
      piBeaconTargetPath: path.join(home, '.pi', 'agent', 'extensions', 'agent-pulse-beacon.ts'),
      agyHooksJsonPath: path.join(home, '.gemini', 'config', 'hooks.json'),
      claudeSettingsPath: path.join(home, '.claude', 'settings.json'),
      codexHooksPath: path.join(home, '.codex', 'hooks.json'),
      workBuddySettingsPath: path.join(home, '.workbuddy', 'settings.json'),
      cliDistPath: '/opt/cli.js',
      onSourceDisabled: (sourceId) => daemon.removeSessionsByAgentType(sourceId),
    });

    const server = new UnixSocketServer({ socketPath });
    daemon = new LiveDaemon({
      ingestion: registry,
      ipc: server,
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      getAgentSources: () => registry.getStatuses(daemon.getActiveCountsBySource()),
      onSourceControl: (control) => registry.applyControl(control),
      isSourceMonitoringEnabled: (sourceId) => registry.isMonitoringEnabled(sourceId),
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());

    // 注入一条 'claude' 别名的 beacon，验证计数归到 'claude-code'
    daemon.handleBeacon({
      kind: 'user_prompt_submit',
      agentType: 'claude',
      sessionId: 'c-alias-1',
      cwd: '/work/demo',
      ts: Date.now(),
    });
    expect(daemon.getActiveCountsBySource().get('claude-code')).toBe(1);

    // workbuddy hook 也能正常产生活跃会话
    const wbRes = await handleWorkBuddyHook(
      {
        hook_event_name: 'UserPromptSubmit',
        session_id: 'wb-1',
        cwd: '/work/demo',
      },
      { sendBeacon: (ev) => daemon.handleBeacon(ev) },
    );
    expect(wbRes.stdoutJson).toBeUndefined();
    expect(daemon.getActiveCountsBySource().get('workbuddy')).toBe(1);

    const client = new UnixSocketClient({ socketPath, reconnect: false });
    const messages: IpcServerMessage[] = [];
    client.onMessage((msg) => messages.push(msg));
    await client.connect();
    cleanups.push(() => client.close());

    const snapshot = await waitFor(
      () =>
        messages.find(
          (m): m is Extract<IpcServerMessage, { type: 'snapshot' }> => m.type === 'snapshot',
        ),
      'initial snapshot',
    );
    expect(snapshot.agentSources).toHaveLength(7);
    expect(snapshot.agentSources?.find((s) => s.id === 'claude-code')?.activeSessionCount).toBe(1);
    expect(snapshot.agentSources?.find((s) => s.id === 'workbuddy')?.activeSessionCount).toBe(1);
    expect(snapshot.agentSources?.find((s) => s.id === 'dsh')?.hookConfigPath).toBe('~/.dsh/hooks.json');

    // 通过 IPC 发送 source_control 关闭 claude-code 监听
    client.send({
      type: 'source_control',
      control: { sourceId: 'claude-code', op: 'set_monitoring', enabled: false },
    });

    const ack = await waitFor(
      () =>
        messages.find(
          (m): m is Extract<IpcServerMessage, { type: 'ack' }> =>
            m.type === 'ack' && m.requestType === 'source_control',
        ),
      'source_control ack',
    );
    expect(ack.ok).toBe(true);

    const sourcesUpdate = await waitFor(
      () =>
        messages.find(
          (m): m is Extract<IpcServerMessage, { type: 'agent_sources_update' }> =>
            m.type === 'agent_sources_update',
        ),
      'agent_sources_update',
    );
    const claudeStatus = sourcesUpdate.agentSources.find((s) => s.id === 'claude-code');
    expect(claudeStatus?.monitoringEnabled).toBe(false);
    expect(claudeStatus?.activeSessionCount).toBe(0);
    expect(sourcesUpdate.lastResult?.ok).toBe(true);

    // 禁用后发来的 beacon 必须被忽略
    daemon.handleBeacon({
      kind: 'user_prompt_submit',
      agentType: 'claude-code',
      sessionId: 'c-ignored-2',
      cwd: '/work/demo',
      ts: Date.now(),
    });
    expect(daemon.getSnapshots().some((s) => s.sessionId === 'c-ignored-2')).toBe(false);
  });

  it('LiveDaemon.getUsageBySource 与 SourceRegistry.getStatuses 正确汇总每源会话数、轮次、动作与 Token', async () => {
    const home = await makeTempDir('vigil-usage-');
    const stateDir = path.join(home, '.agentpulse');
    const socketPath = path.join(home, 'pulse.sock');
    const agyTailer = new MockTailer();
    const claudeTailer = new MockTailer();

    const registry = new SourceRegistry({
      tailers: {
        pi: new MockTailer(),
        antigravity: agyTailer,
        'claude-code': claudeTailer,
        codex: new MockTailer(),
        workbuddy: new MockTailer(),
      },
      homeDir: home,
      stateDir,
      piDir: path.join(home, '.pi'),
      antigravityRoot: path.join(home, '.gemini', 'antigravity'),
      claudeRoot: path.join(home, '.claude'),
      codexRoot: path.join(home, '.codex'),
      workBuddyRoot: path.join(home, '.workbuddy'),
      piBeaconTargetPath: path.join(home, '.pi', 'agent', 'extensions', 'agent-pulse-beacon.ts'),
      agyHooksJsonPath: path.join(home, '.gemini', 'config', 'hooks.json'),
      claudeSettingsPath: path.join(home, '.claude', 'settings.json'),
      codexHooksPath: path.join(home, '.codex', 'hooks.json'),
      workBuddySettingsPath: path.join(home, '.workbuddy', 'settings.json'),
      cliDistPath: '/opt/cli.js',
    });

    let nowMs = 1_700_000_100_000;
    const server = new UnixSocketServer({ socketPath });
    const daemon = new LiveDaemon({
      ingestion: registry,
      ipc: server,
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      now: () => nowMs,
      getAgentSources: () =>
        registry.getStatuses(daemon.getActiveCountsBySource(), daemon.getUsageBySource()),
      isSourceMonitoringEnabled: (sourceId) => registry.isMonitoringEnabled(sourceId),
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());

    // 会话 1（antigravity 历史重放，超过 30 分钟置为非活跃，但仍应计入 trackedSessions 与累计用量）
    const oldTs = nowMs - 40 * 60_000;
    agyTailer.emit({
      sessionId: 'agy-s1',
      agentType: 'antigravity',
      cwd: '/work/demo',
      sourcePath: '/tmp/agy-1.jsonl',
      reset: true,
      events: [
        { kind: 'session_meta', id: 'm1', parentId: null, ts: oldTs, sessionId: 'agy-s1', cwd: '/work/demo', agentType: 'antigravity' },
        { kind: 'user_prompt', id: 'u1', parentId: 'm1', ts: oldTs + 100, text: '检查构建' },
        { kind: 'action_started', id: 'a1s', parentId: 'u1', ts: oldTs + 200, callId: 'c1', tool: 'run_command', category: 'verify' },
        { kind: 'action_finished', id: 'a1f', parentId: 'a1s', ts: oldTs + 300, callId: 'c1', tool: 'run_command', isError: false },
        {
          kind: 'assistant_note',
          id: 'n1',
          parentId: 'a1f',
          ts: oldTs + 400,
          text: '构建通过',
          hasThinking: false,
          stopReason: 'stop',
          model: 'gemini-4-pro',
          totalTokens: 1500,
          outputTokens: 200,
        },
      ],
    });

    // 会话 2（antigravity 30 分钟留存窗口内的已收口会话，更新的 model 与 lastActivityAt）
    nowMs += 5_000;
    agyTailer.emit({
      sessionId: 'agy-s2',
      agentType: 'antigravity',
      cwd: '/work/demo',
      sourcePath: '/tmp/agy-2.jsonl',
      events: [
        { kind: 'session_meta', id: 'm2', parentId: null, ts: nowMs - 500, sessionId: 'agy-s2', cwd: '/work/demo', agentType: 'antigravity' },
        { kind: 'user_prompt', id: 'u2', parentId: 'm2', ts: nowMs - 400, text: '修改配置' },
        { kind: 'action_started', id: 'a2s', parentId: 'u2', ts: nowMs - 300, callId: 'c2', tool: 'edit_file', category: 'mutate' },
        { kind: 'action_finished', id: 'a2f', parentId: 'a2s', ts: nowMs - 200, callId: 'c2', tool: 'edit_file', isError: false },
        { kind: 'action_started', id: 'a3s', parentId: 'a2f', ts: nowMs - 150, callId: 'c3', tool: 'read_file', category: 'inspect' },
        { kind: 'action_finished', id: 'a3f', parentId: 'a3s', ts: nowMs - 100, callId: 'c3', tool: 'read_file', isError: false },
        {
          kind: 'assistant_note',
          id: 'n2',
          parentId: 'a3f',
          ts: nowMs - 50,
          text: '已修改完成',
          hasThinking: true,
          stopReason: 'stop',
          model: 'gemini-4-hydrogen',
          totalTokens: 2500,
          outputTokens: 350,
        },
      ],
    });

    // 会话 3（使用 'claude' 别名）
    claudeTailer.emit({
      sessionId: 'claude-s1',
      agentType: 'claude',
      cwd: '/work/demo',
      sourcePath: '/tmp/claude-1.jsonl',
      events: [
        { kind: 'session_meta', id: 'cm1', parentId: null, ts: nowMs - 1000, sessionId: 'claude-s1', cwd: '/work/demo', agentType: 'claude' },
        { kind: 'user_prompt', id: 'cu1', parentId: 'cm1', ts: nowMs - 900, text: 'hi' },
        {
          kind: 'assistant_note',
          id: 'cn1',
          parentId: 'cu1',
          ts: nowMs - 800,
          text: 'hello',
          hasThinking: false,
          stopReason: 'stop',
          model: 'claude-sonnet-4',
          totalTokens: 900,
          outputTokens: 120,
        },
      ],
    });

    const usageMap = daemon.getUsageBySource();
    const agyUsage = usageMap.get('antigravity');
    expect(agyUsage).toEqual({
      trackedSessions: 2,
      totalTurns: 2,
      totalActions: 3,
      totalTokens: 4000,
      outputTokens: 550,
      lastActivityAt: nowMs,
      latestModel: 'gemini-4-hydrogen',
    });
    expect(usageMap.get('claude-code')).toEqual({
      trackedSessions: 1,
      totalTurns: 1,
      totalActions: 0,
      totalTokens: 900,
      outputTokens: 120,
      lastActivityAt: nowMs,
      latestModel: 'claude-sonnet-4',
    });

    const statuses = registry.getStatuses(daemon.getActiveCountsBySource(), usageMap);
    const agyStatus = statuses.find((s) => s.id === 'antigravity');
    const codexStatus = statuses.find((s) => s.id === 'codex');
    expect(agyStatus?.activeSessionCount).toBe(0);
    expect(agyStatus?.usage).toEqual(agyUsage);
    expect(codexStatus?.usage).toBeUndefined();
  });

  it('LiveDaemon.getActiveCountsBySource 不把 30 分钟留存窗口内的 idle 会话虚报为活跃，仅统计运行中会话', async () => {
    const home = await makeTempDir('vigil-active-counts-');
    const stateDir = path.join(home, '.agentpulse');
    const socketPath = path.join(home, 'pulse.sock');
    const agyTailer = new MockTailer();
    const piTailer = new MockTailer();

    const registry = new SourceRegistry({
      tailers: {
        pi: piTailer,
        antigravity: agyTailer,
        'claude-code': new MockTailer(),
        codex: new MockTailer(),
        workbuddy: new MockTailer(),
      },
      homeDir: home,
      stateDir,
      piDir: path.join(home, '.pi'),
      antigravityRoot: path.join(home, '.gemini', 'antigravity'),
      claudeRoot: path.join(home, '.claude'),
      codexRoot: path.join(home, '.codex'),
      workBuddyRoot: path.join(home, '.workbuddy'),
      piBeaconTargetPath: path.join(home, '.pi', 'agent', 'extensions', 'agent-pulse-beacon.ts'),
      agyHooksJsonPath: path.join(home, '.gemini', 'config', 'hooks.json'),
      claudeSettingsPath: path.join(home, '.claude', 'settings.json'),
      codexHooksPath: path.join(home, '.codex', 'hooks.json'),
      workBuddySettingsPath: path.join(home, '.workbuddy', 'settings.json'),
      cliDistPath: '/opt/cli.js',
    });

    const nowMs = 1_700_000_200_000;
    const server = new UnixSocketServer({ socketPath });
    const daemon = new LiveDaemon({
      ingestion: registry,
      ipc: server,
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      now: () => nowMs,
      getAgentSources: () =>
        registry.getStatuses(daemon.getActiveCountsBySource(), daemon.getUsageBySource()),
      isSourceMonitoringEnabled: (sourceId) => registry.isMonitoringEnabled(sourceId),
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());

    // Antigravity 会话已收口为 idle，但仍在 30 分钟留存窗口内（isActive === true）
    agyTailer.emit({
      sessionId: 'agy-idle-recent',
      agentType: 'antigravity',
      cwd: '/work/demo',
      sourcePath: '/tmp/agy-idle.jsonl',
      events: [
        {
          kind: 'session_meta',
          id: 'am1',
          parentId: null,
          ts: nowMs - 2_000,
          sessionId: 'agy-idle-recent',
          cwd: '/work/demo',
          agentType: 'antigravity',
        },
        { kind: 'user_prompt', id: 'au1', parentId: 'am1', ts: nowMs - 1_500, text: '检查状态' },
        {
          kind: 'assistant_note',
          id: 'an1',
          parentId: 'au1',
          ts: nowMs - 1_000,
          text: '已完成',
          hasThinking: false,
          stopReason: 'stop',
        },
        { kind: 'lifecycle', id: 'alc1', parentId: 'an1', ts: nowMs - 1_000, state: 'idle' },
      ],
    });

    // Pi 会话正在 thinking
    daemon.handleBeacon({
      kind: 'user_prompt_submit',
      agentType: 'pi',
      sessionId: 'pi-thinking-1',
      cwd: '/work/demo',
      ts: nowMs - 500,
    });

    const agySnap = daemon.getSnapshots().find((s) => s.sessionId === 'agy-idle-recent');
    const piSnap = daemon.getSnapshots().find((s) => s.sessionId === 'pi-thinking-1');
    expect(agySnap?.isActive).toBe(true);
    expect(agySnap?.liveState).toBe('idle');
    expect(piSnap?.isActive).toBe(true);
    expect(piSnap?.liveState).toBe('thinking');

    const usageMap = daemon.getUsageBySource();
    const statuses = registry.getStatuses(daemon.getActiveCountsBySource(), usageMap);
    const agyStatus = statuses.find((s) => s.id === 'antigravity');
    const piStatus = statuses.find((s) => s.id === 'pi');

    expect(agyStatus?.activeSessionCount).toBe(0);
    expect(agyStatus?.usage?.trackedSessions).toBe(1);
    expect(piStatus?.activeSessionCount).toBe(1);
  });

  it('AssetWorkbench 覆盖 ~/.codex/AGENTS.md 去重语料，并支持本仓/全局 CLAUDE.md 与 Codex AGENTS.md 导出', async () => {
    const home = await makeTempDir('vigil-sf-home-');
    const repoDir = path.join(home, 'work', 'demo-app');
    const smartflowDir = path.join(home, '.smartflow');
    await mkdir(repoDir, { recursive: true });
    await mkdir(smartflowDir, { recursive: true });
    await mkdir(path.join(home, '.codex'), { recursive: true });

    await writeFile(
      path.join(smartflowDir, 'config.json'),
      JSON.stringify({ workspaces: { pin: [repoDir] } }),
      'utf8',
    );

    // 在 ~/.codex/AGENTS.md 写入一条全局规范用于验证 buildGlobalCorpus 去重
    await writeFile(
      path.join(home, '.codex', 'AGENTS.md'),
      '- 严禁跳过 npx vitest run 直接声称测试通过\n',
      'utf8',
    );

    const dbPath = path.join(smartflowDir, 'trace.db');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE sessions (
        session_id TEXT PRIMARY KEY,
        agent TEXT,
        project_key TEXT,
        cwd TEXT,
        started_at INTEGER,
        last_active_at INTEGER
      );
      CREATE TABLE interaction_verdicts (
        episode_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        project_key TEXT,
        user_turn_id TEXT NOT NULL,
        prompt_version TEXT,
        model_id TEXT,
        tier TEXT,
        feature_key TEXT,
        category TEXT,
        scope TEXT,
        canonical_topic TEXT NOT NULL,
        human_summary TEXT NOT NULL,
        export_target TEXT,
        draft_content TEXT,
        confidence REAL,
        evidence_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);

    const now = Date.now();
    db.prepare(
      'INSERT INTO sessions (session_id, agent, project_key, cwd, started_at, last_active_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run('s1', 'pi', 'demo-app', repoDir, now - 10_000, now);
    db.prepare(
      'INSERT INTO sessions (session_id, agent, project_key, cwd, started_at, last_active_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run('s2', 'claude-code', 'demo-app', repoDir, now - 5_000, now);

    // 1) 已被 ~/.codex/AGENTS.md 覆盖的全局规范（应被去重过滤）
    db.prepare(
      `INSERT INTO interaction_verdicts
       (episode_id, session_id, project_key, user_turn_id, tier, category, scope, canonical_topic, human_summary, export_target, draft_content, confidence, evidence_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'ep-covered',
      's1',
      null,
      'turn-1',
      'global_stage',
      'boundary',
      'global',
      '禁止跳过 npx vitest run 直接汇报通过',
      '严禁跳过 npx vitest run 直接声称测试通过',
      'GLOBAL_AGENTS_MD',
      '严禁跳过 npx vitest run 直接声称测试通过',
      0.92,
      JSON.stringify({
        episodeId: 'ep-covered',
        sessionId: 's1',
        timestamp: now - 2000,
        userText: '不要跳过 npx vitest run',
      }),
      now - 2000,
    );

    // 2) 未被覆盖的项目规则（应产出 repo:agents, repo:claude, global:agents, global:claude, global:codex）
    db.prepare(
      `INSERT INTO interaction_verdicts
       (episode_id, session_id, project_key, user_turn_id, tier, category, scope, canonical_topic, human_summary, export_target, draft_content, confidence, evidence_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'ep-proj-1',
      's1',
      'demo-app',
      'turn-2',
      'repo_rule',
      'boundary',
      'project',
      'ESM 相对导入必须带 .js 后缀',
      'TypeScript ESM 相对导入路径必须显式保留 .js 扩展名',
      'REPO_AGENTS_MD',
      'TypeScript ESM 相对导入路径必须显式保留 .js 扩展名',
      0.9,
      JSON.stringify({
        episodeId: 'ep-proj-1',
        sessionId: 's1',
        timestamp: now - 1000,
        userText: '相对导入带 .js',
      }),
      now - 1000,
    );
    db.prepare(
      `INSERT INTO interaction_verdicts
       (episode_id, session_id, project_key, user_turn_id, tier, category, scope, canonical_topic, human_summary, export_target, draft_content, confidence, evidence_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'ep-proj-2',
      's2',
      'demo-app',
      'turn-3',
      'repo_rule',
      'boundary',
      'project',
      'ESM 相对导入必须带 .js 后缀',
      'TypeScript ESM 相对导入路径必须显式保留 .js 扩展名',
      'REPO_AGENTS_MD',
      'TypeScript ESM 相对导入路径必须显式保留 .js 扩展名',
      0.92,
      JSON.stringify({
        episodeId: 'ep-proj-2',
        sessionId: 's2',
        timestamp: now - 500,
        userText: 'NodeNext 需要 .js 后缀',
      }),
      now - 500,
    );

    // 3) 未被覆盖的全局规则（应产出 global:agents, global:claude, global:codex, global:policy）
    db.prepare(
      `INSERT INTO interaction_verdicts
       (episode_id, session_id, project_key, user_turn_id, tier, category, scope, canonical_topic, human_summary, export_target, draft_content, confidence, evidence_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'ep-global-1',
      's1',
      null,
      'turn-4',
      'global_stage',
      'boundary',
      'global',
      '严禁擅自 git commit',
      '严禁在未经用户确认时自行执行 git commit',
      'GLOBAL_AGENTS_MD',
      '严禁在未经用户确认时自行执行 git commit',
      0.93,
      JSON.stringify({
        episodeId: 'ep-global-1',
        sessionId: 's1',
        timestamp: now - 400,
        userText: '严禁擅自 git commit',
      }),
      now - 400,
    );
    db.prepare(
      `INSERT INTO interaction_verdicts
       (episode_id, session_id, project_key, user_turn_id, tier, category, scope, canonical_topic, human_summary, export_target, draft_content, confidence, evidence_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'ep-global-2',
      's2',
      null,
      'turn-5',
      'global_stage',
      'boundary',
      'global',
      '严禁擅自 git commit',
      '严禁在未经用户确认时自行执行 git commit',
      'GLOBAL_AGENTS_MD',
      '严禁在未经用户确认时自行执行 git commit',
      0.95,
      JSON.stringify({
        episodeId: 'ep-global-2',
        sessionId: 's2',
        timestamp: now - 200,
        userText: '禁止 git commit',
      }),
      now - 200,
    );
    db.close();

    const workbench = new SqliteAssetWorkbenchAdapter({ dbPath, homeDir: home });
    const candidates = workbench.listCandidates();

    // 已被 ~/.codex/AGENTS.md 覆盖的规则不应出现在候选中
    expect(candidates.some((c) => c.title.includes('vitest'))).toBe(false);

    const projectCandidate = candidates.find((c) => c.scope === 'project');
    expect(projectCandidate).toBeDefined();
    expect(projectCandidate?.targetOptions?.map((o) => o.id)).toEqual([
      'vigil:handbook:project',
      'repo:agents',
      'repo:claude',
    ]);

    const globalCandidate = candidates.find((c) => c.scope === 'global');
    expect(globalCandidate).toBeDefined();
    expect(globalCandidate?.exportKind).toBe('l3_hook');
    expect(globalCandidate?.targetOptions?.map((o) => o.id)).toEqual([
      'global:policy',
      'vigil:handbook:global',
    ]);

    // 导出到本仓 CLAUDE.md
    const promoteRes = workbench.applyDecision({
      candidateId: projectCandidate!.id,
      action: 'promote',
      targetOptionId: 'repo:claude',
    });
    expect(promoteRes.ok).toBe(true);
    const repoClaudePath = path.join(repoDir, 'CLAUDE.md');
    expect(existsSync(repoClaudePath)).toBe(true);
    const claudeContent = await readFile(repoClaudePath, 'utf8');
    expect(claudeContent).toContain('# CLAUDE.md');
    expect(claudeContent).toContain('.js');
  });

  it('SourceRegistry 尊重 $CLAUDE_CONFIG_DIR/$CODEX_HOME/$WORKBUDDY_HOME 并检测/升级过期 Pi 扩展', async () => {
    const home = await makeTempDir('vigil-env-home-');
    const customClaude = path.join(home, 'custom-claude');
    const customCodex = path.join(home, 'custom-codex');
    const customWorkBuddy = path.join(home, 'custom-workbuddy');
    await mkdir(customClaude, { recursive: true });
    await mkdir(customCodex, { recursive: true });
    await mkdir(customWorkBuddy, { recursive: true });

    const prevClaude = process.env['CLAUDE_CONFIG_DIR'];
    const prevCodex = process.env['CODEX_HOME'];
    const prevWorkBuddy = process.env['WORKBUDDY_HOME'];
    process.env['CLAUDE_CONFIG_DIR'] = customClaude;
    process.env['CODEX_HOME'] = customCodex;
    process.env['WORKBUDDY_HOME'] = customWorkBuddy;

    try {
      await installClaudeHook({
        settingsPath: path.join(customClaude, 'settings.json'),
        cliDistPath: '/opt/cli.js',
      });
      await installCodexHook({
        hooksPath: path.join(customCodex, 'hooks.json'),
        cliDistPath: '/opt/cli.js',
      });
      await installWorkBuddyHook({
        settingsPath: path.join(customWorkBuddy, 'settings.json'),
        cliDistPath: '/opt/cli.js',
      });

      const claudeTailer = new MockTailer();
      const codexTailer = new MockTailer();
      const workBuddyTailer = new MockTailer();
      const piBeaconTargetPath = path.join(
        home,
        '.pi',
        'agent',
        'extensions',
        'agent-pulse-beacon.ts',
      );
      await mkdir(path.dirname(piBeaconTargetPath), { recursive: true });
      // 写入一个缺失新版内容指纹的旧版 Pi 扩展
      await writeFile(piBeaconTargetPath, '// legacy pi beacon v0.8', 'utf8');

      const registry = new SourceRegistry({
        tailers: {
          pi: new MockTailer(),
          antigravity: new MockTailer(),
          'claude-code': claudeTailer,
          codex: codexTailer,
          workbuddy: workBuddyTailer,
        },
        homeDir: home,
        stateDir: path.join(home, '.agentpulse'),
        piBeaconTargetPath,
        cliDistPath: '/opt/cli.js',
      });

      const beforeRepair = new Map(registry.getStatuses().map((s) => [s.id, s]));
      expect(beforeRepair.get('claude-code')?.detectedOnDisk).toBe(true);
      expect(beforeRepair.get('claude-code')?.hookInstalled).toBe(true);
      expect(beforeRepair.get('codex')?.detectedOnDisk).toBe(true);
      expect(beforeRepair.get('codex')?.hookInstalled).toBe(true);
      expect(beforeRepair.get('workbuddy')?.detectedOnDisk).toBe(true);
      expect(beforeRepair.get('workbuddy')?.hookInstalled).toBe(true);
      expect(beforeRepair.get('pi')?.hookInstalled).toBe(false);
      expect(isPiBeaconInstalled({ targetPath: piBeaconTargetPath })).toBe(false);

      // watchFile 应路由到环境变量指定目录
      await registry.watchFile(path.join(customClaude, 'projects', 'p1', 's1.jsonl'));
      await registry.watchFile(path.join(customCodex, 'sessions', 'r1.jsonl'));
      await registry.watchFile(path.join(customWorkBuddy, 'projects', 'p1', 's1.jsonl'));
      expect(claudeTailer.watchedFiles).toHaveLength(1);
      expect(codexTailer.watchedFiles).toHaveLength(1);
      expect(workBuddyTailer.watchedFiles).toHaveLength(1);

      // verifyAndRepairHooks 安全升级过期的 Pi 扩展
      const repair = await registry.verifyAndRepairHooks();
      expect(repair.piBeaconUpgraded).toBe(true);
      expect(repair.repairedSources).toEqual(['pi']);
      expect(isPiBeaconInstalled({ targetPath: piBeaconTargetPath })).toBe(true);

      const afterRepair = new Map(registry.getStatuses().map((s) => [s.id, s]));
      expect(afterRepair.get('pi')?.hookInstalled).toBe(true);

      // 未安装过 Pi 扩展时，verifyAndRepairHooks 不得强行写入
      await installPiBeaconFile({ targetPath: piBeaconTargetPath, uninstall: true });
      const repairWhenMissing = await registry.verifyAndRepairHooks();
      expect(repairWhenMissing.piBeaconUpgraded).toBe(false);
      expect(existsSync(piBeaconTargetPath)).toBe(false);
    } finally {
      if (prevClaude === undefined) delete process.env['CLAUDE_CONFIG_DIR'];
      else process.env['CLAUDE_CONFIG_DIR'] = prevClaude;
      if (prevCodex === undefined) delete process.env['CODEX_HOME'];
      else process.env['CODEX_HOME'] = prevCodex;
      if (prevWorkBuddy === undefined) delete process.env['WORKBUDDY_HOME'];
      else process.env['WORKBUDDY_HOME'] = prevWorkBuddy;
    }
  });
});
