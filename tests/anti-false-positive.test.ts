import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { UnixSocketClient } from '../src/adapters/ipc/unix-socket-client.js';
import { UnixSocketServer } from '../src/adapters/ipc/unix-socket-server.js';
import { handleAgyPreToolUse } from '../src/app/agy-hook.js';
import { parseJsoncObject } from '../src/app/config-file-editor.js';
import {
  handleClaudeHook,
  installClaudeHook,
  stripJsoncComments,
} from '../src/app/claude-hook.js';
import {
  ensureCodexHooksFeatureEnabled,
  handleCodexHook,
  installCodexHook,
} from '../src/app/codex-hook.js';
import { InteractionBroker } from '../src/app/daemon/interaction-broker.js';
import { LiveDaemon, isExternalApprovalTargetPath } from '../src/app/live-daemon.js';
import { captureTerminalRoutingHint } from '../src/app/terminal-env.js';
import {
  handleWorkBuddyHook,
  installWorkBuddyHook,
  isWorkBuddyHookInstalled,
} from '../src/app/workbuddy-hook.js';
import { SessionEngine } from '../src/domain/index.js';
import type { FactEvent } from '../src/domain/types.js';
import type {
  BeaconEvent,
  InteractionRequest,
  InteractionResponse,
  IpcServerHandlers,
  IpcServerMessage,
  IpcServerPort,
  L2DiagnosisRequest,
  LiveFactsBatch,
  LiveIngestionPort,
  SemanticAnnotation,
  SemanticDiagnoserPort,
} from '../src/ports/index.js';

const TS = 1_740_000_000_000;
const CWD = '/work/demo-app';

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

async function makeTempDir(prefix = 'vigil-afp-'): Promise<string> {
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

class MockIngestion implements LiveIngestionPort {
  async start(): Promise<void> {}
  async stop(): Promise<void> {}
}

class MockIpc implements IpcServerPort {
  readonly messages: IpcServerMessage[] = [];
  async start(_handlers: IpcServerHandlers): Promise<void> {}
  broadcast(message: IpcServerMessage): void {
    this.messages.push(message);
  }
  async stop(): Promise<void> {}
}

afterEach(async () => {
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

// ============================================================================
// 1. Codex config.toml, PermissionRequest vs PreToolUse, auto_review & always_allow
// ============================================================================

describe('codex parity & config.toml', () => {
  it('ensureCodexHooksFeatureEnabled 保留注释与既有 [features] 项且幂等', async () => {
    const dir = await makeTempDir();
    const tomlPath = path.join(dir, 'config.toml');

    await writeFile(
      tomlPath,
      [
        '# Codex user settings',
        'model = "gpt-5-codex"',
        '',
        '[features]',
        '# keep existing feature flag',
        'unified_exec = true',
        'hooks = false # enable later',
        '',
      ].join('\n'),
      'utf8',
    );

    const first = await ensureCodexHooksFeatureEnabled(tomlPath);
    expect(first).toBe(true);
    const updated = await readFile(tomlPath, 'utf8');
    expect(updated).toContain('# Codex user settings');
    expect(updated).toContain('unified_exec = true');
    expect(updated).toContain('hooks = true # enable later');
    expect(updated.match(/\[features\]/gu)).toHaveLength(1);

    const second = await ensureCodexHooksFeatureEnabled(tomlPath);
    expect(second).toBe(false);

    // 若 [features] 存在但缺少 hooks 键，插在 [features] 下且不重复建表头
    const tomlNoHooksPath = path.join(dir, 'config-no-hooks.toml');
    await writeFile(tomlNoHooksPath, '[features]\nfoo = true\n', 'utf8');
    expect(await ensureCodexHooksFeatureEnabled(tomlNoHooksPath)).toBe(true);
    const noHooksOut = await readFile(tomlNoHooksPath, 'utf8');
    expect(noHooksOut).toBe('[features]\nhooks = true\nfoo = true\n');

    // installCodexHook 会同步启用 config.toml 且二次安装幂等
    const codexRoot = await makeTempDir('vigil-codex-root-');
    const firstInstall = await installCodexHook({
      codexRoot,
      cliDistPath: '/opt/vigil/cli.js',
    });
    expect(firstInstall.changed).toBe(true);
    expect(existsSync(firstInstall.configTomlPath)).toBe(true);
    expect(await readFile(firstInstall.configTomlPath, 'utf8')).toContain('hooks = true');

    const secondInstall = await installCodexHook({
      codexRoot,
      cliDistPath: '/opt/vigil/cli.js',
    });
    expect(secondInstall.changed).toBe(false);
  });

  it('PermissionRequest 输出 decision.behavior 而 PreToolUse 输出 permissionDecision，且支持 always_allow 与 vigil.rules', async () => {
    const codexRoot = await makeTempDir('vigil-codex-rules-');
    const rulesPath = path.join(codexRoot, 'rules', 'vigil.rules');

    const permAlways = await handleCodexHook(
      {
        hook_event_name: 'PermissionRequest',
        session_id: 'cx-1',
        cwd: CWD,
        tool_name: 'Bash',
        tool_use_id: 'tu-1',
        tool_input: { command: 'git status' },
      },
      {
        codexRoot,
        rulesPath,
        policy: {
          version: 1,
          commandGuards: [
            {
              id: 'confirm-rm',
              pattern: '\\brm\\s+-rf\\b',
              action: 'confirm',
              reason: '测试显式规则确认',
            },
          ],
          codeRules: [],
          deliveryContracts: [],
        },
        sendBeacon: () => undefined,
        requestInteraction: async (req) => ({
          requestId: req.requestId,
          action: 'always_allow',
        }),
      },
    );
    expect(permAlways.stdoutJson).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PermissionRequest',
        decision: { behavior: 'allow' },
      },
    });
    const rulesContent = await readFile(rulesPath, 'utf8');
    expect(rulesContent).toContain('prefix_rule(pattern = ["git", "status"], decision = "allow")');

    // 不安全/复杂管道命令不写入 prefix_rule
    const preAllow = await handleCodexHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'cx-1',
        cwd: CWD,
        tool_name: 'Bash',
        tool_input: { command: 'echo hi && rm -rf /tmp/x' },
      },
      {
        codexRoot,
        rulesPath,
        policy: {
          version: 1,
          commandGuards: [
            {
              id: 'confirm-rm',
              pattern: '\\brm\\s+-rf\\b',
              action: 'confirm',
              reason: '测试显式规则确认',
            },
          ],
          codeRules: [],
          deliveryContracts: [],
        },
        sendBeacon: () => undefined,
        requestInteraction: async (req) => ({
          requestId: req.requestId,
          action: 'always_allow',
        }),
      },
    );
    expect(preAllow.stdoutJson).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'allow',
      },
    });
    expect(await readFile(rulesPath, 'utf8')).toBe(rulesContent);
  });

  it('approvals_reviewer 为 auto_review 或 guardian_subagent 时静默退出，且忽略占位钩子与正确映射 Interrupt', async () => {
    const dir = await makeTempDir();
    const configTomlPath = path.join(dir, 'config.toml');
    await writeFile(configTomlPath, 'approvals_reviewer = "auto_review"\n', 'utf8');

    let called = 0;
    const beacons: BeaconEvent[] = [];

    const fromToml = await handleCodexHook(
      {
        hook_event_name: 'PermissionRequest',
        session_id: 'cx-auto',
        cwd: CWD,
        tool_name: 'Bash',
        tool_input: { command: 'npm test' },
      },
      {
        configTomlPath,
        sendBeacon: (ev) => {
          beacons.push(ev);
        },
        requestInteraction: async (req) => {
          called += 1;
          return { requestId: req.requestId, action: 'allow' };
        },
      },
    );
    expect(fromToml.stdoutJson).toBeUndefined();
    expect(called).toBe(0);
    expect(beacons).toHaveLength(0);

    const fromPayload = await handleCodexHook(
      {
        hook_event_name: 'PermissionRequest',
        approvals_reviewer: 'guardian_subagent',
        session_id: 'cx-guard',
        cwd: CWD,
        tool_name: 'Bash',
        tool_input: { command: 'npm test' },
      },
      {
        configTomlPath: path.join(dir, 'missing.toml'),
        sendBeacon: (ev) => {
          beacons.push(ev);
        },
        requestInteraction: async (req) => {
          called += 1;
          return { requestId: req.requestId, action: 'allow' };
        },
      },
    );
    expect(fromPayload.stdoutJson).toBeUndefined();
    expect(called).toBe(0);

    // 占位钩子 cwd === '/' 且无 transcript_path
    await handleCodexHook(
      { hook_event_name: 'SessionStart', session_id: 'placeholder', cwd: '/' },
      {
        sendBeacon: (ev) => {
          beacons.push(ev);
        },
      },
    );
    expect(beacons).toHaveLength(0);

    // SubagentStop 不结算父会话；Interrupt 结算并标记 aborted
    await handleCodexHook(
      { hook_event_name: 'SubagentStop', session_id: 'cx-main', agent_id: 'sub-1', cwd: CWD },
      {
        sendBeacon: (ev) => {
          beacons.push(ev);
        },
      },
    );
    expect(beacons).toHaveLength(0);

    await handleCodexHook(
      { hook_event_name: 'Interrupt', session_id: 'cx-main', cwd: CWD },
      {
        sendBeacon: (ev) => {
          beacons.push(ev);
        },
      },
    );
    expect(beacons).toHaveLength(1);
    expect(beacons[0]?.kind).toBe('agent_settled');
    expect(beacons[0]?.stopReason).toBe('aborted');
  });
});

// ============================================================================
// 2. Claude & WorkBuddy parity (always_allow, Notification, JSONC, terminal)
// ============================================================================

describe('claude & workbuddy parity', () => {
  it('always_allow 对 Bash 绝不下发 * 通配 updatedPermissions，mcp__* 保持工具级放行，AGY 也兼容 always_allow', async () => {
    const bashAlways = await handleClaudeHook(
      {
        hook_event_name: 'PermissionRequest',
        session_id: 'cl-1',
        cwd: CWD,
        tool_name: 'Bash',
        tool_use_id: 'tu-bash',
        tool_input: { command: 'npm test' },
      },
      {
        sendBeacon: () => undefined,
        requestInteraction: async (req) => ({
          requestId: req.requestId,
          action: 'always_allow',
        }),
      },
    );
    expect(bashAlways.stdoutJson).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PermissionRequest',
        decision: {
          behavior: 'allow',
        },
      },
    });

    const mcpAlways = await handleClaudeHook(
      {
        hook_event_name: 'PermissionRequest',
        session_id: 'cl-1',
        cwd: CWD,
        tool_name: 'mcp__context7__query',
        tool_input: { query: 'vitest' },
      },
      {
        sendBeacon: () => undefined,
        requestInteraction: async (req) => ({
          requestId: req.requestId,
          action: 'always_allow',
        }),
      },
    );
    expect(mcpAlways.stdoutJson).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PermissionRequest',
        decision: {
          behavior: 'allow',
          updatedPermissions: [
            {
              type: 'addRules',
              rules: [{ toolName: 'mcp__context7__query' }],
              behavior: 'allow',
              destination: 'session',
            },
          ],
        },
      },
    });

    const agyAlways = await handleAgyPreToolUse(
      {
        tool_name: 'run_command',
        tool_input: { CommandLine: 'rm -rf /tmp/test-agy', Cwd: CWD },
      },
      {
        cwd: CWD,
        policy: {
          version: 1,
          commandGuards: [
            {
              id: 'rm-rf-confirm',
              pattern: 'rm\\s+-rf',
              action: 'confirm',
              message: '高危删除需确认',
            },
          ],
        },
        requestInteraction: async (req) => ({
          requestId: req.requestId,
          action: 'always_allow',
        }),
      },
    );
    expect(agyAlways).toEqual({ decision: 'allow' });
  });

  it('Notification 忽略 auth_*、映射 permission_prompt/idle_prompt；SubagentStop 不误结算；AskUserQuestion 重复问题去重', async () => {
    const beacons: BeaconEvent[] = [];
    const requests: InteractionRequest[] = [];

    await handleClaudeHook(
      {
        hook_event_name: 'Notification',
        notification_type: 'auth_success',
        session_id: 'cl-n',
        cwd: CWD,
      },
      { sendBeacon: (ev) => { beacons.push(ev); } },
    );
    expect(beacons).toHaveLength(0);

    await handleClaudeHook(
      {
        hook_event_name: 'Notification',
        notification_type: 'permission_prompt',
        message: 'Allow edit?',
        session_id: 'cl-n',
        cwd: CWD,
      },
      { sendBeacon: (ev) => { beacons.push(ev); } },
    );
    await handleClaudeHook(
      {
        hook_event_name: 'Notification',
        notification_type: 'idle_prompt',
        session_id: 'cl-n',
        cwd: CWD,
      },
      { sendBeacon: (ev) => { beacons.push(ev); } },
    );
    await handleClaudeHook(
      {
        hook_event_name: 'SubagentStop',
        session_id: 'cl-n',
        agent_id: 'sub-2',
        cwd: CWD,
      },
      { sendBeacon: (ev) => { beacons.push(ev); } },
    );
    expect(beacons.map((b) => b.kind)).toEqual(['ui_prompt_start', 'agent_settled']);
    expect(beacons[0]?.promptMessage).toBe('Allow edit?');

    // 重复问题文本去重 (_2)
    const qaRes = await handleClaudeHook(
      {
        hook_event_name: 'PermissionRequest',
        session_id: 'cl-qa-dup',
        cwd: CWD,
        tool_name: 'AskUserQuestion',
        tool_input: {
          questions: [
            { question: '选择模式？', options: [{ label: 'Fast' }] },
            { question: '选择模式？', options: [{ label: 'Safe' }] },
          ],
        },
      },
      {
        sendBeacon: () => undefined,
        requestInteraction: async (req) => {
          requests.push(req);
          return {
            requestId: req.requestId,
            action: 'answer',
            answers: [
              { questionIndex: 0, selectedOptions: ['Fast'] },
              { questionIndex: 1, selectedOptions: ['Safe'] },
            ],
          };
        },
      },
    );
    expect(requests[0]?.questions?.map((q) => q.question)).toEqual(['选择模式？', '选择模式？_2']);
    expect(
      (qaRes.stdoutJson?.hookSpecificOutput as { decision: { updatedInput: { answers: Record<string, string> } } })
        .decision.updatedInput.answers,
    ).toEqual({
      '选择模式？': 'Fast',
      '选择模式？_2': 'Safe',
    });
  });

  it('JSONC 容错与损坏配置拒绝覆写，且 WorkBuddy 保留 codeisland-bridge hooks', async () => {
    const dir = await makeTempDir();
    const claudeSettings = path.join(dir, 'claude-settings.json');
    await writeFile(
      claudeSettings,
      `{\n  // comment with url https://example.com\n  "model": "claude-sonnet-4-5", /* block */\n  "hooks": {}\n}\n`,
      'utf8',
    );
    expect(stripJsoncComments('{"a": "http://x // y"} // c')).toBe('{"a": "http://x // y"} ');

    const claudeRes = await installClaudeHook({
      settingsPath: claudeSettings,
      cliDistPath: '/opt/cli.js',
    });
    expect(claudeRes.installed).toBe(true);
    const rawAfterClaude = await readFile(claudeSettings, 'utf8');
    expect(rawAfterClaude).toContain('// comment with url https://example.com');
    const parsedClaude = parseJsoncObject(rawAfterClaude) as {
      hooks: Record<string, unknown>;
    };
    expect(parsedClaude.hooks.Notification).toBeDefined();
    expect(parsedClaude.hooks.SubagentStart).toBeDefined();
    expect(parsedClaude.hooks.SubagentStop).toBeDefined();

    // 损坏 JSON 绝不覆写
    const brokenPath = path.join(dir, 'broken.json');
    await writeFile(brokenPath, '{ broken json', 'utf8');
    await expect(installClaudeHook({ settingsPath: brokenPath })).rejects.toThrow();
    expect(await readFile(brokenPath, 'utf8')).toBe('{ broken json');

    // WorkBuddy 保留现有 codeisland-bridge
    const wbSettings = path.join(dir, 'workbuddy-settings.json');
    await writeFile(
      wbSettings,
      JSON.stringify(
        {
          hooks: {
            PermissionRequest: [
              { hooks: [{ type: 'command', command: 'codeisland-bridge --source workbuddy', timeout: 600 }] },
            ],
          },
        },
        null,
        2,
      ),
      'utf8',
    );
    await installWorkBuddyHook({ settingsPath: wbSettings, cliDistPath: '/opt/cli.js' });
    expect(isWorkBuddyHookInstalled({ settingsPath: wbSettings })).toBe(true);
    const wbInstalled = JSON.parse(await readFile(wbSettings, 'utf8')) as {
      hooks: { PermissionRequest: Array<{ hooks: Array<{ command: string }> }> };
    };
    expect(wbInstalled.hooks.PermissionRequest).toHaveLength(2);
    expect(wbInstalled.hooks.PermissionRequest[0]?.hooks[0]?.command).toBe(
      'codeisland-bridge --source workbuddy',
    );

    await installWorkBuddyHook({
      settingsPath: wbSettings,
      cliDistPath: '/opt/cli.js',
      uninstall: true,
    });
    expect(isWorkBuddyHookInstalled({ settingsPath: wbSettings })).toBe(false);
    const wbAfter = JSON.parse(await readFile(wbSettings, 'utf8')) as typeof wbInstalled;
    expect(wbAfter.hooks.PermissionRequest).toHaveLength(1);
    expect(wbAfter.hooks.PermissionRequest[0]?.hooks[0]?.command).toBe(
      'codeisland-bridge --source workbuddy',
    );

    // WorkBuddy hook 处理器透传 agentType = 'workbuddy' 与 terminal hint
    const terminal = captureTerminalRoutingHint(
      {
        TERM_PROGRAM: 'iTerm.app',
        __CFBundleIdentifier: 'com.googlecode.iterm2',
        ITERM_SESSION_ID: 'w0t0p0:ABC-123',
        SSH_TTY: 'ttys004',
      },
      { ppid: 0, skipSubprocess: true },
    );
    expect(terminal).toEqual({
      termProgram: 'iTerm.app',
      termBundleId: 'com.googlecode.iterm2',
      itermSessionId: 'ABC-123',
      tty: '/dev/ttys004',
    });

    const wbBeacons: BeaconEvent[] = [];
    const wbReqs: InteractionRequest[] = [];
    await handleWorkBuddyHook(
      {
        hook_event_name: 'PermissionRequest',
        session_id: 'wb-sess-9',
        cwd: CWD,
        tool_name: 'Edit',
        tool_use_id: 'wb-tu-1',
        tool_input: { file_path: `${CWD}/a.ts` },
      },
      {
        terminal,
        sendBeacon: (ev) => { wbBeacons.push(ev); },
        requestInteraction: async (req) => {
          wbReqs.push(req);
          return { requestId: req.requestId, action: 'allow' };
        },
      },
    );
    expect(wbBeacons[0]?.agentType).toBe('workbuddy');
    expect(wbBeacons[0]?.terminal).toEqual(terminal);
    expect(wbReqs[0]?.toolUseId).toBe('wb-tu-1');
    expect(wbReqs[0]?.terminal).toEqual(terminal);
  });
});

// ============================================================================
// 3. InteractionBroker replay dedup, orphan permission drain & terminal IPC
// ============================================================================

describe('InteractionBroker dedup, orphan drain & terminal IPC', () => {
  it('重放去重 superseded 旧卡，并支持 tool_end/agent_settled 孤儿权限清理', async () => {
    const broadcasts: IpcServerMessage[] = [];
    const now = TS;
    const broker = new InteractionBroker({
      findSession: () => undefined,
      getSessionByKey: () => undefined,
      onSessionUpdated: () => undefined,
      broadcast: (msg) => broadcasts.push(msg),
      now: () => now,
      log: () => undefined,
    });

    const firstP = broker.enqueue({
      requestId: 'req-1',
      kind: 'permission',
      agentType: 'claude-code',
      sessionId: 's-dedup',
      cwd: CWD,
      projectName: 'demo-app',
      toolName: 'Bash',
      toolUseId: 'tu-dup',
      command: 'npm test',
      createdAt: TS,
      expiresAt: TS + 600_000,
    });

    const secondP = broker.enqueue({
      requestId: 'req-2',
      kind: 'permission',
      agentType: 'claude-code',
      sessionId: 's-dedup',
      cwd: CWD,
      projectName: 'demo-app',
      toolName: 'Bash',
      toolUseId: 'tu-dup',
      command: 'npm test',
      createdAt: TS + 100,
      expiresAt: TS + 600_100,
    });

    const firstRes = await firstP;
    expect(firstRes).toEqual({
      requestId: 'req-1',
      action: 'fallback_native',
      reason: 'superseded',
    });
    expect(broker.getPendingInteractions().map((r) => r.requestId)).toEqual(['req-2']);

    // 不匹配的 toolUseId 不应清理 req-2
    expect(
      broker.resolveOrphanForActivity({
        sessionId: 's-dedup',
        toolUseId: 'tu-other',
        eventKind: 'tool_end',
      }),
    ).toBe(0);
    expect(broker.getPendingInteractions()).toHaveLength(1);

    // 匹配的 toolUseId 清理 req-2
    expect(
      broker.resolveOrphanForActivity({
        sessionId: 's-dedup',
        toolUseId: 'tu-dup',
        eventKind: 'tool_end',
      }),
    ).toBe(1);
    expect(await secondP).toEqual({
      requestId: 'req-2',
      action: 'fallback_native',
      reason: 'resolved_in_terminal',
    });
    expect(broker.getPendingInteractions()).toHaveLength(0);

    // 无 toolUseId 的挂起请求按 (sessionId, agentId) 清理
    const noTuP = broker.enqueue({
      requestId: 'req-3',
      kind: 'permission',
      agentType: 'codex',
      sessionId: 's-orphan',
      agentId: 'agent-a',
      cwd: CWD,
      projectName: 'demo-app',
      toolName: 'Bash',
      command: 'ls',
      createdAt: TS + 200,
      expiresAt: TS + 600_200,
    });
    // agentId 不匹配不清理
    expect(
      broker.resolveOrphanForActivity({
        sessionId: 's-orphan',
        agentId: 'agent-b',
        eventKind: 'agent_settled',
      }),
    ).toBe(0);
    // agentId 匹配清理
    expect(
      broker.resolveOrphanForActivity({
        sessionId: 's-orphan',
        agentId: 'agent-a',
        eventKind: 'agent_settled',
      }),
    ).toBe(1);
    expect(await noTuP).toEqual({
      requestId: 'req-3',
      action: 'fallback_native',
      reason: 'resolved_in_terminal',
    });
  });

  it('LiveDaemon + UnixSocketServer 保留 terminal 提示，并在终端 tool_end 后自动收口挂起权限', async () => {
    const dir = await makeTempDir('vigil-term-ipc-');
    const socketPath = path.join(dir, 'pulse.sock');
    const server = new UnixSocketServer({ socketPath });
    const daemon = new LiveDaemon({
      ingestion: new MockIngestion(),
      ipc: server,
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());

    const uiClient = new UnixSocketClient({ socketPath, reconnect: false });
    const uiMsgs: IpcServerMessage[] = [];
    uiClient.onMessage((msg) => uiMsgs.push(msg));
    await uiClient.connect();
    cleanups.push(() => uiClient.close());
    await waitFor(
      () => uiMsgs.find((m) => m.type === 'snapshot'),
      'ui snapshot',
    );

    const terminal = {
      termProgram: 'WezTerm',
      weztermPane: '42',
      tty: '/dev/ttys009',
    };

    const hookClient = new UnixSocketClient({ socketPath, reconnect: false });
    const hookMsgs: IpcServerMessage[] = [];
    hookClient.onMessage((msg) => hookMsgs.push(msg));
    await hookClient.connect();
    cleanups.push(() => hookClient.close());

    hookClient.send({
      type: 'beacon',
      event: {
        kind: 'user_prompt_submit',
        agentType: 'claude-code',
        sessionId: 'term-s1',
        cwd: CWD,
        ts: Date.now(),
        terminal,
      },
    });
    await waitFor(
      () => daemon.getSnapshots().find((s) => s.sessionId === 'term-s1'),
      'session created',
    );
    expect(daemon.getSnapshots().find((s) => s.sessionId === 'term-s1')?.terminal).toEqual(terminal);

    hookClient.send({
      type: 'interaction_request',
      request: {
        requestId: 'term-req-1',
        kind: 'permission',
        agentType: 'claude-code',
        sessionId: 'term-s1',
        cwd: CWD,
        projectName: 'demo-app',
        toolName: 'Bash',
        toolUseId: 'tu-term-1',
        command: 'npm test',
        terminal,
        createdAt: Date.now(),
        expiresAt: Date.now() + 600_000,
      },
    });

    await waitFor(
      () =>
        uiMsgs.find(
          (m): m is Extract<IpcServerMessage, { type: 'interaction_prompt' }> =>
            m.type === 'interaction_prompt' && m.request.requestId === 'term-req-1',
        ),
      'interaction_prompt',
    );

    // 模拟用户在终端放行，随后 hook 收到 PostToolUse -> tool_end beacon
    hookClient.send({
      type: 'beacon',
      event: {
        kind: 'tool_end',
        agentType: 'claude-code',
        sessionId: 'term-s1',
        cwd: CWD,
        toolName: 'Bash',
        toolCallId: 'tu-term-1',
        ts: Date.now(),
      },
    });

    const resultMsg = await waitFor(
      () =>
        hookMsgs.find(
          (m): m is Extract<IpcServerMessage, { type: 'interaction_result' }> =>
            m.type === 'interaction_result' && m.response.requestId === 'term-req-1',
        ),
      'interaction_result after orphan drain',
    );
    expect(resultMsg.response).toEqual({
      requestId: 'term-req-1',
      action: 'fallback_native',
      reason: 'resolved_in_terminal',
    });
  });
});

// ============================================================================
// 4. LiveDaemon Antigravity Anti-False-Positive Filter
// ============================================================================

describe('LiveDaemon Antigravity anti-false-positive gate', () => {
  function agyBatch(
    sessionId: string,
    events: readonly FactEvent[],
    overrides: Partial<LiveFactsBatch> = {},
  ): LiveFactsBatch {
    return {
      sessionId,
      agentType: 'antigravity',
      cwd: CWD,
      sourcePath: `/tmp/${sessionId}/transcript.jsonl`,
      events,
      warnings: [],
      ...overrides,
    };
  }

  it('isExternalApprovalTargetPath 正确区分工作区内、brain 与工作区外路径', () => {
    expect(isExternalApprovalTargetPath(undefined, CWD)).toBe(false);
    expect(isExternalApprovalTargetPath('', CWD)).toBe(false);
    expect(isExternalApprovalTargetPath('src/app/cli.ts', CWD)).toBe(false);
    expect(isExternalApprovalTargetPath(`${CWD}/src/app/cli.ts`, CWD)).toBe(false);
    expect(
      isExternalApprovalTargetPath('/Users/demo/.gemini/antigravity/brain/conv-1/plan.md', CWD),
    ).toBe(false);
    expect(isExternalApprovalTargetPath('../secret.txt', CWD)).toBe(true);
    expect(isExternalApprovalTargetPath('/Users/demo/Downloads/secret.txt', CWD)).toBe(true);
  });

  it('子代理、工作区内文件、普通沙盒命令与通用 MCP 工具绝不误报 waiting_user', async () => {
    let now = TS;
    const daemon = new LiveDaemon({
      ingestion: new MockIngestion(),
      ipc: new MockIpc(),
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      processProbe: {
        async probeCommand() {
          return { verdict: 'not_found' };
        },
      },
      now: () => now,
    });

    // 1) 子代理普通命令（无显式提权标记）跳过审批门禁（显式越界文件/提权审批仍会放行）
    daemon.handleBatch(
      agyBatch('agy-sub', [
        {
          id: 'm-sub',
          parentId: null,
          ts: TS,
          kind: 'session_meta',
          sessionId: 'agy-sub',
          cwd: `${CWD}-sub`,
          agentType: 'antigravity',
          parentSession: 'agy-parent',
        },
        {
          id: 'a-sub',
          parentId: 'm-sub',
          ts: TS,
          kind: 'action_started',
          callId: 'c-sub',
          tool: 'run_command',
          category: 'verify',
          command: 'npm test',
        },
        { id: 'lc-sub', parentId: 'a-sub', ts: TS, kind: 'lifecycle', state: 'executing_tool' },
      ], { cwd: `${CWD}-sub` }),
    );

    // 2) 工作区内 write_file
    daemon.handleBatch(
      agyBatch('agy-local-file', [
        {
          id: 'm-lf',
          parentId: null,
          ts: TS,
          kind: 'session_meta',
          sessionId: 'agy-local-file',
          cwd: `${CWD}-lf`,
          agentType: 'antigravity',
        },
        {
          id: 'a-lf',
          parentId: 'm-lf',
          ts: TS,
          kind: 'action_started',
          callId: 'c-lf',
          tool: 'edit_file',
          category: 'mutate',
          targetPath: `${CWD}-lf/src/index.ts`,
        },
        { id: 'lc-lf', parentId: 'a-lf', ts: TS, kind: 'lifecycle', state: 'executing_tool' },
      ], { cwd: `${CWD}-lf` }),
    );

    // 3) 普通沙盒 run_command（无 requiresApprovalHint 且非高危）
    daemon.handleBatch(
      agyBatch('agy-safe-cmd', [
        {
          id: 'm-sc',
          parentId: null,
          ts: TS,
          kind: 'session_meta',
          sessionId: 'agy-safe-cmd',
          cwd: `${CWD}-sc`,
          agentType: 'antigravity',
        },
        {
          id: 'a-sc',
          parentId: 'm-sc',
          ts: TS,
          kind: 'action_started',
          callId: 'c-sc',
          tool: 'run_command',
          category: 'verify',
          command: 'npm test',
        },
        { id: 'lc-sc', parentId: 'a-sc', ts: TS, kind: 'lifecycle', state: 'executing_tool' },
      ], { cwd: `${CWD}-sc` }),
    );

    // 4) 通用 MCP 工具
    daemon.handleBatch(
      agyBatch('agy-mcp', [
        {
          id: 'm-mcp',
          parentId: null,
          ts: TS,
          kind: 'session_meta',
          sessionId: 'agy-mcp',
          cwd: `${CWD}-mcp`,
          agentType: 'antigravity',
        },
        {
          id: 'a-mcp',
          parentId: 'm-mcp',
          ts: TS,
          kind: 'action_started',
          callId: 'c-mcp',
          tool: 'mcp_agy-fast_fast_batch_search',
          category: 'inspect',
        },
        { id: 'lc-mcp', parentId: 'a-mcp', ts: TS, kind: 'lifecycle', state: 'executing_tool' },
      ], { cwd: `${CWD}-mcp` }),
    );

    now = TS + 20_000;
    daemon.checkStalled();
    await Promise.resolve();

    for (const id of ['agy-sub', 'agy-local-file', 'agy-safe-cmd', 'agy-mcp']) {
      const snap = daemon.getSnapshots().find((s) => s.sessionId === id);
      expect(snap?.liveState).toBe('executing_tool');
    }
  });

  it('工作区外文件读取、requiresApprovalHint 命令与高危 rm -rf 命令正确进入 waiting_user', async () => {
    let now = TS;
    const daemon = new LiveDaemon({
      ingestion: new MockIngestion(),
      ipc: new MockIpc(),
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      processProbe: {
        async probeCommand() {
          return { verdict: 'not_found' };
        },
      },
      now: () => now,
    });

    // 1) 工作区外文件读取
    daemon.handleBatch(
      agyBatch('agy-ext-file', [
        {
          id: 'm-ef',
          parentId: null,
          ts: TS,
          kind: 'session_meta',
          sessionId: 'agy-ext-file',
          cwd: `${CWD}-ef`,
          agentType: 'antigravity',
        },
        {
          id: 'a-ef',
          parentId: 'm-ef',
          ts: TS,
          kind: 'action_started',
          callId: 'c-ef',
          tool: 'read_file',
          category: 'inspect',
          targetPath: '/Users/demo/Downloads/secret.txt',
        },
        { id: 'lc-ef', parentId: 'a-ef', ts: TS, kind: 'lifecycle', state: 'executing_tool' },
      ], { cwd: `${CWD}-ef` }),
    );

    // 2) requiresApprovalHint: true 的 run_command
    daemon.handleBatch(
      agyBatch('agy-hint-cmd', [
        {
          id: 'm-hc',
          parentId: null,
          ts: TS,
          kind: 'session_meta',
          sessionId: 'agy-hint-cmd',
          cwd: `${CWD}-hc`,
          agentType: 'antigravity',
        },
        {
          id: 'a-hc',
          parentId: 'm-hc',
          ts: TS,
          kind: 'action_started',
          callId: 'c-hc',
          tool: 'run_command',
          category: 'other',
          command: 'npm test',
          requiresApprovalHint: true,
        },
        { id: 'lc-hc', parentId: 'a-hc', ts: TS, kind: 'lifecycle', state: 'executing_tool' },
      ], { cwd: `${CWD}-hc` }),
    );

    // 3) 高危 rm -rf 命令（两步探针）
    daemon.handleBatch(
      agyBatch('agy-danger-cmd', [
        {
          id: 'm-dc',
          parentId: null,
          ts: TS,
          kind: 'session_meta',
          sessionId: 'agy-danger-cmd',
          cwd: `${CWD}-dc`,
          agentType: 'antigravity',
        },
        {
          id: 'a-dc',
          parentId: 'm-dc',
          ts: TS,
          kind: 'action_started',
          callId: 'c-dc',
          tool: 'run_command',
          category: 'other',
          command: 'rm -rf /tmp/old-build',
        },
        { id: 'lc-dc', parentId: 'a-dc', ts: TS, kind: 'lifecycle', state: 'executing_tool' },
      ], { cwd: `${CWD}-dc` }),
    );

    now = TS + 3_600;
    daemon.checkStalled();
    await Promise.resolve();

    expect(daemon.getSnapshots().find((s) => s.sessionId === 'agy-ext-file')?.liveState).toBe(
      'waiting_user',
    );
    expect(daemon.getSnapshots().find((s) => s.sessionId === 'agy-hint-cmd')?.liveState).toBe(
      'waiting_user',
    );
    expect(daemon.getSnapshots().find((s) => s.sessionId === 'agy-danger-cmd')?.liveState).toBe(
      'executing_tool',
    );

    // 第二步探针（+1.5s）后，高危命令进入 waiting_user
    now = TS + 5_200;
    daemon.checkStalled();
    await Promise.resolve();
    expect(daemon.getSnapshots().find((s) => s.sessionId === 'agy-danger-cmd')?.liveState).toBe(
      'waiting_user',
    );
  });

  it('2-Origin × Explicit Mode 契约精确标注 origin, transport, presentationMode 与 policyRuleLabel', async () => {
    const captured: InteractionRequest[] = [];
    const policy = {
      version: 1 as const,
      commandGuards: [
        {
          id: 'confirm-rm',
          pattern: '\\brm\\s+-rf\\b',
          action: 'confirm' as const,
          reason: '测试策略门禁',
        },
      ],
      codeRules: [],
      deliveryContracts: [],
    };
    const capture = async (req: InteractionRequest): Promise<InteractionResponse> => {
      captured.push(req);
      return { requestId: req.requestId, action: 'allow' };
    };

    // 1. Claude PreToolUse policy gate
    await handleClaudeHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'cl-meta',
        cwd: CWD,
        tool_name: 'Bash',
        tool_input: { command: 'rm -rf /tmp/test' },
      },
      { policy, sendBeacon: () => undefined, requestInteraction: capture },
    );

    // 2. Codex PreToolUse policy gate
    await handleCodexHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'cx-meta',
        cwd: CWD,
        tool_name: 'Bash',
        tool_input: { command: 'rm -rf /tmp/test' },
      },
      {
        configTomlPath: path.join(await makeTempDir('cx-meta-'), 'missing.toml'),
        policy,
        sendBeacon: () => undefined,
        requestInteraction: capture,
      },
    );

    // 3. Claude PermissionRequest: host_permission, plan_review, single_select, multi_select
    await handleClaudeHook(
      {
        hook_event_name: 'PermissionRequest',
        session_id: 'cl-meta',
        cwd: CWD,
        tool_name: 'Bash',
        tool_input: { command: 'npm test' },
      },
      { sendBeacon: () => undefined, requestInteraction: capture },
    );
    await handleClaudeHook(
      {
        hook_event_name: 'PermissionRequest',
        session_id: 'cl-meta',
        cwd: CWD,
        tool_name: 'ExitPlanMode',
        tool_input: { plan: 'Step 1' },
      },
      { sendBeacon: () => undefined, requestInteraction: capture },
    );
    await handleClaudeHook(
      {
        hook_event_name: 'PermissionRequest',
        session_id: 'cl-meta',
        cwd: CWD,
        tool_name: 'AskUserQuestion',
        tool_input: {
          questions: [{ question: 'Pick one', options: [{ label: 'A' }, { label: 'B' }] }],
        },
      },
      { sendBeacon: () => undefined, requestInteraction: capture },
    );
    await handleClaudeHook(
      {
        hook_event_name: 'PermissionRequest',
        session_id: 'cl-meta',
        cwd: CWD,
        tool_name: 'AskUserQuestion',
        tool_input: {
          questions: [
            { question: 'Pick many', multiSelect: true, options: [{ label: 'X' }, { label: 'Y' }] },
          ],
        },
      },
      { sendBeacon: () => undefined, requestInteraction: capture },
    );

    // 4. Codex PermissionRequest: host_permission & single_select
    const cxCfgDir = await makeTempDir('cx-perm-');
    await handleCodexHook(
      {
        hook_event_name: 'PermissionRequest',
        session_id: 'cx-meta',
        cwd: CWD,
        tool_name: 'Bash',
        tool_input: { command: 'npm test' },
      },
      {
        configTomlPath: path.join(cxCfgDir, 'missing.toml'),
        sendBeacon: () => undefined,
        requestInteraction: capture,
      },
    );
    await handleCodexHook(
      {
        hook_event_name: 'PermissionRequest',
        session_id: 'cx-meta',
        cwd: CWD,
        tool_name: 'request_user_input',
        tool_input: {
          questions: [{ question: 'Mode?', options: [{ label: 'Fast' }, { label: 'Safe' }] }],
        },
      },
      {
        configTomlPath: path.join(cxCfgDir, 'missing.toml'),
        sendBeacon: () => undefined,
        requestInteraction: capture,
      },
    );

    expect(captured.map((r) => ({
      agentType: r.agentType,
      origin: r.origin,
      transport: r.transport,
      presentationMode: r.presentationMode,
      policyRuleLabel: r.policyRuleLabel,
    }))).toEqual([
      {
        agentType: 'claude-code',
        origin: 'vigil_policy_hook',
        transport: 'protocol_hook',
        presentationMode: 'policy_gate',
        policyRuleLabel: 'confirm-rm',
      },
      {
        agentType: 'codex',
        origin: 'vigil_policy_hook',
        transport: 'protocol_hook',
        presentationMode: 'policy_gate',
        policyRuleLabel: 'confirm-rm',
      },
      {
        agentType: 'claude-code',
        origin: 'host_native_prompt',
        transport: 'protocol_hook',
        presentationMode: 'host_permission',
        policyRuleLabel: undefined,
      },
      {
        agentType: 'claude-code',
        origin: 'host_native_prompt',
        transport: 'protocol_hook',
        presentationMode: 'plan_review',
        policyRuleLabel: undefined,
      },
      {
        agentType: 'claude-code',
        origin: 'host_native_prompt',
        transport: 'protocol_hook',
        presentationMode: 'single_select',
        policyRuleLabel: undefined,
      },
      {
        agentType: 'claude-code',
        origin: 'host_native_prompt',
        transport: 'protocol_hook',
        presentationMode: 'multi_select',
        policyRuleLabel: undefined,
      },
      {
        agentType: 'codex',
        origin: 'host_native_prompt',
        transport: 'protocol_hook',
        presentationMode: 'host_permission',
        policyRuleLabel: undefined,
      },
      {
        agentType: 'codex',
        origin: 'host_native_prompt',
        transport: 'protocol_hook',
        presentationMode: 'single_select',
        policyRuleLabel: undefined,
      },
    ]);
  });
});
