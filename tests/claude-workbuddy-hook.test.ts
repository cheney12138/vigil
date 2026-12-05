import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { AgentPulsePolicy } from '@agentpulse/policy';

import {
  buildClaudeHookCommand,
  handleClaudeHook,
  installClaudeHook,
  isClaudeHookInstalled,
  isVigilHookCommand,
} from '../src/app/claude-hook.js';
import { parseJsoncObject } from '../src/app/config-file-editor.js';
import { LiveDaemon } from '../src/app/live-daemon.js';
import {
  handleWorkBuddyHook,
  installWorkBuddyHook,
  isWorkBuddyHookInstalled,
} from '../src/app/workbuddy-hook.js';
import { SessionEngine } from '../src/domain/index.js';
import type {
  BeaconEvent,
  InteractionRequest,
  IpcServerHandlers,
  IpcServerMessage,
  IpcServerPort,
  L2DiagnosisRequest,
  LiveFactsBatch,
  LiveIngestionPort,
  RuntimeGuardrailHint,
  SemanticAnnotation,
  SemanticDiagnoserPort,
} from '../src/ports/index.js';

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

async function makeTempDir(prefix = 'vigil-cl-wb-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

class NoopIngestion implements LiveIngestionPort {
  async start(_onBatch: (batch: LiveFactsBatch) => void): Promise<void> {}
  async stop(): Promise<void> {}
}

class NoopIpc implements IpcServerPort {
  async start(_handlers: IpcServerHandlers): Promise<void> {}
  broadcast(_message: IpcServerMessage): void {}
  async stop(): Promise<void> {}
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

describe('claude & workbuddy hook fixes', () => {
  it('固化绝对 node 路径，并兼容匹配绝对路径与旧版裸 node 命令', async () => {
    const dir = await makeTempDir();
    const claudeSettings = path.join(dir, 'claude-settings.json');
    const wbSettings = path.join(dir, 'workbuddy-settings.json');
    const customNode = '/opt/homebrew/Cellar/node/22.0.0/bin/node';
    const cliDist = '/Users/dev/My Vigil/dist/app/cli.js';

    const builtCmd = buildClaudeHookCommand(cliDist, 'workbuddy', customNode);
    expect(builtCmd).toBe(`${customNode} "${cliDist}" hook workbuddy`);
    expect(isVigilHookCommand(builtCmd, ['hook workbuddy'])).toBe(true);
    expect(isVigilHookCommand('node /old/cli.js hook workbuddy', ['hook workbuddy'])).toBe(true);
    expect(isVigilHookCommand('"/path with space/node" /old/cli.js hook claude')).toBe(true);

    const claudeInstall = await installClaudeHook({
      settingsPath: claudeSettings,
      cliDistPath: cliDist,
      nodeExecutable: customNode,
    });
    expect(claudeInstall.hookCommand).toBe(`${customNode} "${cliDist}" hook claude`);
    expect(isClaudeHookInstalled({ settingsPath: claudeSettings })).toBe(true);

    const wbInstall = await installWorkBuddyHook({
      settingsPath: wbSettings,
      cliDistPath: cliDist,
      nodeExecutable: customNode,
    });
    expect(wbInstall.hookCommand).toBe(`${customNode} "${cliDist}" hook workbuddy`);
    expect(isWorkBuddyHookInstalled({ settingsPath: wbSettings })).toBe(true);

    // 旧的裸 node 格式也能被识别并升级
    const legacySettings = path.join(dir, 'legacy-settings.json');
    await writeFile(
      legacySettings,
      JSON.stringify({
        hooks: {
          Stop: [
            {
              hooks: [{ type: 'command', command: 'node /legacy/cli.js hook claude', timeout: 5 }],
            },
          ],
        },
      }),
      'utf8',
    );
    expect(isClaudeHookInstalled({ settingsPath: legacySettings })).toBe(true);
    const upgraded = await installClaudeHook({
      settingsPath: legacySettings,
      cliDistPath: cliDist,
      nodeExecutable: customNode,
    });
    expect(upgraded.changed).toBe(true);
    const parsedUpgraded = parseJsoncObject(await readFile(legacySettings, 'utf8')) as {
      hooks: { Stop: Array<{ hooks: Array<{ command: string }> }> };
    };
    expect(parsedUpgraded.hooks.Stop).toHaveLength(1);
    expect(parsedUpgraded.hooks.Stop[0]?.hooks[0]?.command).toBe(
      `${customNode} "${cliDist}" hook claude`,
    );
  });

  it('保留 JSONC 注释、尾逗号与 dotfiles 软链接不被破坏', async () => {
    const dir = await makeTempDir();
    const dotfilesDir = path.join(dir, 'dotfiles');
    await mkdir(dotfilesDir, { recursive: true });
    const realFile = path.join(dotfilesDir, 'settings.json');
    const linkFile = path.join(dir, 'settings.json');

    const jsoncContent = `{
  // 用户顶层注释 https://example.com
  "theme": "dark",
  /* 保留块注释与尾逗号 */
  "permissions": {
    "allow": ["Read",],
  },
  "hooks": {
    "PermissionRequest": [
      {
        "matcher": "Edit",
        "hooks": [{ "type": "command", "command": "codeisland-bridge --source workbuddy", "timeout": 600 }]
      }
    ]
  },
  "model": "sonnet",
}
`;
    await writeFile(realFile, jsoncContent, 'utf8');
    await symlink(realFile, linkFile);

    const installed = await installWorkBuddyHook({
      settingsPath: linkFile,
      cliDistPath: '/opt/vigil/dist/app/cli.js',
      nodeExecutable: '/usr/local/bin/node',
    });
    expect(installed.installed).toBe(true);
    expect(installed.changed).toBe(true);

    // 软链接必须保持，且真实文件内容保留全部注释与键序
    expect((await lstat(linkFile)).isSymbolicLink()).toBe(true);
    const afterInstallRaw = await readFile(realFile, 'utf8');
    expect(afterInstallRaw).toContain('// 用户顶层注释 https://example.com');
    expect(afterInstallRaw).toContain('/* 保留块注释与尾逗号 */');
    expect(afterInstallRaw.indexOf('"theme"')).toBeLessThan(afterInstallRaw.indexOf('"hooks"'));
    expect(afterInstallRaw.indexOf('"hooks"')).toBeLessThan(afterInstallRaw.indexOf('"model"'));

    // 卸载同样保留软链接与 JSONC 注释
    const uninstalled = await installWorkBuddyHook({
      settingsPath: linkFile,
      cliDistPath: '/opt/vigil/dist/app/cli.js',
      nodeExecutable: '/usr/local/bin/node',
      uninstall: true,
    });
    expect(uninstalled.installed).toBe(false);
    expect(uninstalled.changed).toBe(true);
    expect((await lstat(linkFile)).isSymbolicLink()).toBe(true);
    const afterUninstallRaw = await readFile(realFile, 'utf8');
    expect(afterUninstallRaw).toContain('// 用户顶层注释 https://example.com');
    expect(afterUninstallRaw).toContain('/* 保留块注释与尾逗号 */');
    expect(afterUninstallRaw).toContain('codeisland-bridge --source workbuddy');
  });

  it('安装 StopFailure 与工具类 matcher:"*"，且卸载兼容带/不带 matcher 的旧条目', async () => {
    const dir = await makeTempDir();
    const settingsPath = path.join(dir, 'settings.json');
    const cliDistPath = '/opt/vigil/dist/app/cli.js';

    await installClaudeHook({
      settingsPath,
      cliDistPath,
      nodeExecutable: '/opt/homebrew/bin/node',
    });

    const doc = parseJsoncObject(await readFile(settingsPath, 'utf8')) as {
      hooks: Record<
        string,
        Array<{ matcher?: string; hooks: Array<{ type: string; command: string }> }>
      >;
    };

    expect(doc.hooks.StopFailure).toBeDefined();
    expect(doc.hooks.StopFailure?.[0]?.hooks[0]?.command).toContain('hook claude');

    for (const toolEvent of [
      'PreToolUse',
      'PostToolUse',
      'PostToolUseFailure',
      'PermissionRequest',
    ]) {
      expect(doc.hooks[toolEvent]?.[0]?.matcher).toBe('*');
    }

    // 混合注入不带 matcher 的旧 Vigil 条目与第三方条目，验证一次 uninstall 全部清理干净
    doc.hooks.PreToolUse!.push({
      hooks: [{ type: 'command', command: 'node /old/cli.js hook claude' }],
    });
    doc.hooks.PreToolUse!.push({
      matcher: 'Bash',
      hooks: [{ type: 'command', command: 'echo custom-guard' }],
    });
    await writeFile(settingsPath, `${JSON.stringify(doc, null, 2)}\n`, 'utf8');

    const removed = await installClaudeHook({
      settingsPath,
      cliDistPath,
      uninstall: true,
    });
    expect(removed.installed).toBe(false);
    expect(removed.changed).toBe(true);

    const after = parseJsoncObject(await readFile(settingsPath, 'utf8')) as typeof doc;
    expect(after.hooks.PreToolUse).toHaveLength(1);
    expect(after.hooks.PreToolUse?.[0]?.hooks[0]?.command).toBe('echo custom-guard');
    expect(after.hooks.StopFailure).toBeUndefined();
    expect(after.hooks.PermissionRequest).toBeUndefined();

    // SubagentStart / SubagentStop 不会发出覆盖主会话状态的 beacon
    const beacons: BeaconEvent[] = [];
    await handleClaudeHook(
      { hook_event_name: 'SubagentStart', session_id: 'main-s1', agent_id: 'sub-1', cwd: dir },
      { sendBeacon: (ev) => { beacons.push(ev); } },
    );
    await handleClaudeHook(
      { hook_event_name: 'SubagentStop', session_id: 'main-s1', agent_id: 'sub-1', cwd: dir },
      { sendBeacon: (ev) => { beacons.push(ev); } },
    );
    expect(beacons).toHaveLength(0);
  });

  it('WorkBuddy 小写 shell 别名与 cmd/script 命中 commandGuards，且文件写工具触发 runtimeHint', async () => {
    const policy: AgentPulsePolicy = {
      version: 1,
      commandGuards: [
        { id: 'deny-push', pattern: '\\bgit\\s+push\\b', action: 'deny', reason: '禁止自动 push' },
        { id: 'confirm-rm', pattern: '\\brm\\s+-rf\\b', action: 'confirm', reason: '删除需确认' },
      ],
      codeRules: [],
      deliveryContracts: [],
    };

    // 1) bash / exec_command / run_command / shell / terminal + cmd / script
    const denyExec = await handleWorkBuddyHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'wb-shell-1',
        cwd: '/repo',
        tool_name: 'exec_command',
        tool_input: { cmd: 'git push origin main' },
      },
      { policy, sendBeacon: () => undefined },
    );
    expect(denyExec.stdoutJson).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: '【仓库红线拦截 · deny-push】禁止自动 push',
      },
    });

    const requests: InteractionRequest[] = [];
    const confirmBash = await handleWorkBuddyHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'wb-shell-2',
        cwd: '/repo',
        tool_name: 'bash',
        tool_input: { script: 'rm -rf /tmp/wb-test' },
      },
      {
        policy,
        sendBeacon: () => undefined,
        requestInteraction: async (req) => {
          requests.push(req);
          return { requestId: req.requestId, action: 'always_allow' };
        },
      },
    );
    expect(requests).toHaveLength(1);
    expect(requests[0]?.toolName).toBe('bash');
    expect(requests[0]?.command).toBe('rm -rf /tmp/wb-test');
    expect(confirmBash.stdoutJson).toMatchObject({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'allow',
        additionalContext: expect.stringContaining('always_allow'),
      },
    });
    expect(
      (confirmBash.stdoutJson?.hookSpecificOutput as { additionalContext: string }).additionalContext,
    ).toContain('confirm-rm');

    // 2) WorkBuddy edit_file / write_file / str_replace / patch_file 触发 sendBeaconWithHint 并返回 runtimeHint
    for (const [toolName, input] of [
      ['edit_file', { file_path: '/repo/src/shared.ts' }],
      ['write_file', { filePath: '/repo/src/shared.ts' }],
      ['str_replace', { path: '/repo/src/shared.ts' }],
      ['patch_file', { file: '/repo/src/shared.ts' }],
    ] as const) {
      const hintedBeacons: BeaconEvent[] = [];
      const res = await handleWorkBuddyHook(
        {
          hook_event_name: 'PreToolUse',
          session_id: 'wb-file-1',
          cwd: '/repo',
          tool_name: toolName,
          tool_input: input,
        },
        {
          sendBeaconWithHint: (ev): RuntimeGuardrailHint => {
            hintedBeacons.push(ev);
            return {
              kind: 'file_conflict',
              message: '[Vigil 并发协同提醒] 另一个活跃会话正在修改 shared.ts',
            };
          },
        },
      );
      expect(hintedBeacons).toHaveLength(1);
      expect(hintedBeacons[0]?.targetPath).toBe('/repo/src/shared.ts');
      expect(res.stdoutJson).toEqual({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          additionalContext: '[Vigil 并发协同提醒] 另一个活跃会话正在修改 shared.ts',
        },
      });
    }

    // 3) 与 LiveDaemon 端到端联动验证 edit_file 并发文件冲突命中
    const daemon = new LiveDaemon({
      ingestion: new NoopIngestion(),
      ipc: new NoopIpc(),
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());
    daemon.setRuntimeGuardrailHintsEnabled(true);

    await handleClaudeHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'cl-active',
        transcript_path: '/tmp/cl-active.jsonl',
        cwd: '/repo',
        tool_name: 'Edit',
        tool_input: { file_path: '/repo/src/conflict.ts' },
      },
      { sendBeaconWithHint: (ev) => daemon.handleBeacon(ev) },
    );

    const wbConflict = await handleWorkBuddyHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'wb-active',
        transcript_path: '/tmp/wb-active.jsonl',
        cwd: '/repo',
        tool_name: 'edit_file',
        tool_input: { filePath: 'src/conflict.ts' },
      },
      { sendBeaconWithHint: (ev) => daemon.handleBeacon(ev) },
    );
    expect(wbConflict.stdoutJson).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        additionalContext: expect.stringContaining('[Vigil 并发协同提醒]'),
      },
    });
  });

  it('fallback_native / 异常时补发 ui_prompt_end 避免 waiting_user 泄漏，并抑制迟到 Notification(permission_prompt)', async () => {
    const daemon = new LiveDaemon({
      ingestion: new NoopIngestion(),
      ipc: new NoopIpc(),
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());

    let clock = 1_765_000_000_000;

    // 先建立真实活动会话
    await handleClaudeHook(
      {
        hook_event_name: 'UserPromptSubmit',
        session_id: 'race-s1',
        transcript_path: '/tmp/race-s1.jsonl',
        cwd: '/repo',
      },
      {
        now: () => clock,
        sendBeacon: (ev) => {
          daemon.handleBeacon(ev);
        },
      },
    );

    // 1) PermissionRequest 遇 fallback_native：必须配对 ui_prompt_end，不可卡在 waiting_user
    clock += 100;
    const fbBeacons: BeaconEvent[] = [];
    const fbRes = await handleClaudeHook(
      {
        hook_event_name: 'PermissionRequest',
        session_id: 'race-s1',
        cwd: '/repo',
        tool_name: 'Bash',
        tool_input: { command: 'npm test' },
      },
      {
        now: () => clock,
        sendBeacon: (ev) => {
          fbBeacons.push(ev);
          daemon.handleBeacon(ev);
        },
        requestInteraction: async (req) => ({
          requestId: req.requestId,
          action: 'fallback_native',
          reason: 'no_ui_subscribers',
        }),
      },
    );
    expect(fbRes.stdoutJson).toBeUndefined();
    expect(fbBeacons.map((b) => b.kind)).toEqual(['ui_prompt_start', 'ui_prompt_end']);
    expect(daemon.getSnapshots().find((s) => s.sessionId === 'race-s1')?.liveState).toBe('thinking');

    // 2) PermissionRequest 在灵动岛放行后，紧接着到达迟到的 Notification(permission_prompt) 必须被抑制
    clock += 100;
    await handleClaudeHook(
      {
        hook_event_name: 'PermissionRequest',
        session_id: 'race-s1',
        cwd: '/repo',
        tool_name: 'Bash',
        tool_input: { command: 'npm test' },
      },
      {
        now: () => clock,
        sendBeacon: (ev) => {
          daemon.handleBeacon(ev);
        },
        requestInteraction: async (req) => ({
          requestId: req.requestId,
          action: 'allow',
        }),
      },
    );

    clock += 50;
    const lateNotifBeacons: BeaconEvent[] = [];
    await handleClaudeHook(
      {
        hook_event_name: 'Notification',
        notification_type: 'permission_prompt',
        message: 'Allow Bash?',
        session_id: 'race-s1',
        cwd: '/repo',
      },
      {
        now: () => clock,
        sendBeacon: (ev) => {
          lateNotifBeacons.push(ev);
          daemon.handleBeacon(ev);
        },
      },
    );
    expect(lateNotifBeacons).toHaveLength(0);
    expect(daemon.getSnapshots().find((s) => s.sessionId === 'race-s1')?.liveState).toBe('thinking');
  });

  it('AskUserQuestion 兼容 toolInput.question 单题非数组兜底形态，且空题不发孤立 ui_prompt_start', async () => {
    // 1) 空题不发 ui_prompt_start
    const emptyBeacons: BeaconEvent[] = [];
    const emptyRes = await handleClaudeHook(
      {
        hook_event_name: 'PermissionRequest',
        session_id: 'qa-empty',
        cwd: '/repo',
        tool_name: 'AskUserQuestion',
        tool_input: {},
      },
      { sendBeacon: (ev) => { emptyBeacons.push(ev); } },
    );
    expect(emptyRes.stdoutJson).toBeUndefined();
    expect(emptyBeacons).toHaveLength(0);

    // 2) 扁平单题 { question: '...', options: [...] }
    const flatRequests: InteractionRequest[] = [];
    const flatRes = await handleClaudeHook(
      {
        hook_event_name: 'PermissionRequest',
        session_id: 'qa-flat',
        cwd: '/repo',
        tool_name: 'AskUserQuestion',
        tool_input: {
          question: '是否继续部署？',
          options: [
            { label: '继续', description: '立即执行' },
            { label: '取消', description: '终止流程' },
          ],
        },
      },
      {
        sendBeacon: () => undefined,
        requestInteraction: async (req) => {
          flatRequests.push(req);
          return {
            requestId: req.requestId,
            action: 'answer',
            answers: [{ questionIndex: 0, selectedOptions: ['继续 — 立即执行'] }],
          };
        },
      },
    );
    expect(flatRequests[0]?.kind).toBe('question');
    expect(flatRequests[0]?.questions).toEqual([
      {
        question: '是否继续部署？',
        options: ['继续 — 立即执行', '取消 — 终止流程'],
        isMultiSelect: false,
      },
    ]);
    expect(flatRes.stdoutJson).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PermissionRequest',
        decision: {
          behavior: 'allow',
          updatedInput: {
            question: '是否继续部署？',
            options: [
              { label: '继续', description: '立即执行' },
              { label: '取消', description: '终止流程' },
            ],
            answers: {
              '是否继续部署？': '继续',
            },
          },
        },
      },
    });

    // 3) 嵌套单题对象 { question: { question: '...', options: [...], multiSelect: true } }
    const nestedRequests: InteractionRequest[] = [];
    const nestedRes = await handleWorkBuddyHook(
      {
        hook_event_name: 'PermissionRequest',
        session_id: 'qa-nested',
        cwd: '/repo',
        tool_name: 'ask_user_question',
        tool_input: {
          question: {
            question: '选择要启用的模块？',
            multiSelect: true,
            options: ['Auth', 'Metrics'],
          },
        },
      },
      {
        sendBeacon: () => undefined,
        requestInteraction: async (req) => {
          nestedRequests.push(req);
          return {
            requestId: req.requestId,
            action: 'answer',
            answers: [{ questionIndex: 0, selectedOptions: ['Auth', 'Metrics'] }],
          };
        },
      },
    );
    expect(nestedRequests[0]?.questions).toEqual([
      {
        question: '选择要启用的模块？',
        options: ['Auth', 'Metrics'],
        isMultiSelect: true,
      },
    ]);
    expect(nestedRes.stdoutJson).toMatchObject({
      hookSpecificOutput: {
        hookEventName: 'PermissionRequest',
        decision: {
          behavior: 'allow',
          updatedInput: {
            answers: {
              '选择要启用的模块？': 'Auth, Metrics',
            },
          },
        },
      },
    });
  });
});
