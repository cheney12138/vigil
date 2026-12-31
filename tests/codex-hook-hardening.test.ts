import { existsSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  areCodexVigilHooksTrustedSync,
  buildCodexHookCommand,
  buildCodexHookTrustKey,
  collectVigilCodexHookTrustEntries,
  combineAdditionalContext,
  computeCodexHookTrustedHash,
  ensureCodexHooksFeatureEnabled,
  extractSafePrefixTokens,
  findDeclaredCodexMcpServerId,
  handleCodexHook,
  installCodexHook,
  isCodexHookInstalled,
  readCodexApprovalsReviewer,
  readCodexApprovalsReviewerFromToml,
  removeCodexConfigTomlFeaturesHooks,
  removeCodexConfigTomlHookTrust,
  updateCodexConfigTomlFeaturesHooks,
  updateCodexConfigTomlHookTrust,
} from '../src/app/codex-hook.js';
import {
  SourceRegistry,
  type WatchableIngestionPort,
} from '../src/app/daemon/source-registry.js';
import { enqueueHeadlessSteeringSync } from '../src/adapters/headless-steering/fs-steering-store.js';
import type { BeaconEvent, InteractionRequest, LiveFactsBatch, RuntimeGuardrailHint } from '../src/ports/index.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix = 'vigil-codex-hardening-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
});

// ============================================================================
// 1. 绝对 node 路径安装、检测与兼容升级
// ============================================================================

describe('codex hook hardening — 绝对 node 路径', () => {
  it('buildCodexHookCommand 固化绝对 node 路径并在含空格路径时安全加引号', () => {
    const cmd = buildCodexHookCommand('/opt/vigil/dist/app/cli.js', '/opt/homebrew/bin/node');
    expect(cmd).toBe('/opt/homebrew/bin/node /opt/vigil/dist/app/cli.js hook codex');

    const spaced = buildCodexHookCommand(
      '/Applications/Vigil App/dist/cli.js',
      '/Users/dev/Library/Application Support/node/bin/node',
    );
    expect(spaced).toBe(
      '"/Users/dev/Library/Application Support/node/bin/node" "/Applications/Vigil App/dist/cli.js" hook codex',
    );

    const defaultCmd = buildCodexHookCommand('/opt/vigil/dist/app/cli.js');
    expect(defaultCmd).toContain(process.execPath.includes(' ') ? `"${process.execPath}"` : process.execPath);
    expect(defaultCmd).toContain('/opt/vigil/dist/app/cli.js hook codex');
  });

  it('isCodexHookInstalled 与 uninstall 兼容绝对路径与旧版裸 node，安装时自动升级为绝对路径', async () => {
    const dir = await makeTempDir();
    const hooksPath = path.join(dir, 'hooks.json');
    const configTomlPath = path.join(dir, 'config.toml');
    const cliDistPath = '/opt/vigil/dist/app/cli.js';
    const customNode = '/opt/homebrew/bin/node';

    // 模拟旧版裸 node 安装
    await writeFile(
      hooksPath,
      JSON.stringify(
        {
          hooks: {
            PreToolUse: [
              { hooks: [{ type: 'command', command: `node ${cliDistPath} hook codex`, timeout: 600 }] },
            ],
            Stop: [
              { hooks: [{ type: 'command', command: 'echo third-party-stop', timeout: 5 }] },
            ],
          },
        },
        null,
        2,
      ),
      'utf8',
    );

    expect(isCodexHookInstalled({ hooksPath })).toBe(true);

    // 重新安装升级为绝对 node 路径
    const upgraded = await installCodexHook({
      hooksPath,
      configTomlPath,
      cliDistPath,
      nodeExecutable: customNode,
    });
    expect(upgraded.installed).toBe(true);
    expect(upgraded.changed).toBe(true);
    expect(upgraded.hookCommand).toBe(`${customNode} ${cliDistPath} hook codex`);
    expect(isCodexHookInstalled({ hooksPath })).toBe(true);

    const parsedAfterUpgrade = JSON.parse(await readFile(hooksPath, 'utf8')) as {
      hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>>;
    };
    expect(parsedAfterUpgrade.hooks.PreToolUse).toHaveLength(1);
    expect(parsedAfterUpgrade.hooks.PreToolUse?.[0]?.hooks[0]?.command).toBe(
      `${customNode} ${cliDistPath} hook codex`,
    );
    expect(parsedAfterUpgrade.hooks.Stop).toHaveLength(2);
    expect(parsedAfterUpgrade.hooks.Stop?.[0]?.hooks[0]?.command).toBe('echo third-party-stop');

    // 卸载保留第三方 hook
    const uninstalled = await installCodexHook({
      hooksPath,
      configTomlPath,
      cliDistPath,
      nodeExecutable: customNode,
      uninstall: true,
    });
    expect(uninstalled.installed).toBe(false);
    expect(uninstalled.changed).toBe(true);
    expect(isCodexHookInstalled({ hooksPath })).toBe(false);

    const parsedAfterUninstall = JSON.parse(await readFile(hooksPath, 'utf8')) as {
      hooks: Record<string, Array<{ hooks: Array<{ command: string }> }>>;
    };
    expect(parsedAfterUninstall.hooks.PreToolUse).toBeUndefined();
    expect(parsedAfterUninstall.hooks.Stop).toHaveLength(1);
    expect(parsedAfterUninstall.hooks.Stop?.[0]?.hooks[0]?.command).toBe('echo third-party-stop');
  });
});

// ============================================================================
// 2. config.toml TOML 词法扫描与 [features] 根治修复
// ============================================================================

describe('codex hook hardening — updateCodexConfigTomlFeaturesHooks', () => {
  it('忽略多行字符串 """...""" / \'\'\'...\'\'\' 与引号内的 [features] / # 注释', () => {
    const raw = [
      'model = "gpt-5"',
      'system_prompt = """',
      '[features]',
      'hooks = false',
      '"""',
      "literal_note = '''",
      '[features]',
      'hooks = false',
      "'''",
      'inline_note = "not a # comment [features]"',
      '',
    ].join('\n');

    const res = updateCodexConfigTomlFeaturesHooks(raw);
    expect(res.changed).toBe(true);
    // 多行字符串内的 hooks = false 必须原封不动保留
    expect(res.content).toContain('system_prompt = """\n[features]\nhooks = false\n"""');
    expect(res.content).toContain("literal_note = '''\n[features]\nhooks = false\n'''");
    // 末尾安全追加真实的 [features]\nhooks = true
    expect(res.content.endsWith('\n[features]\nhooks = true\n')).toBe(true);
  });

  it('顶层已存在 features.shell_tool = true 时更新/插入顶层 features.hooks = true，绝不追加 [features] 表头', () => {
    const raw = [
      '# user top-level dotted features',
      'model = "gpt-5"',
      'features.shell_tool = true',
      '',
      '[mcp_servers.context7]',
      'command = "npx"',
      '',
    ].join('\n');

    const first = updateCodexConfigTomlFeaturesHooks(raw);
    expect(first.changed).toBe(true);
    expect(first.content).not.toMatch(/^\s*\[features\]/mu);
    expect(first.content).toContain('features.shell_tool = true\nfeatures.hooks = true\n');
    expect(first.content).toContain('[mcp_servers.context7]');

    // 幂等
    const second = updateCodexConfigTomlFeaturesHooks(first.content);
    expect(second.changed).toBe(false);
    expect(second.content).toBe(first.content);

    // 顶层 features.hooks = false 时原地改为 true（保留行尾注释）
    const withFalse = [
      'features.shell_tool = true',
      'features.hooks = false # enable via vigil',
      '',
    ].join('\n');
    const updatedFalse = updateCodexConfigTomlFeaturesHooks(withFalse);
    expect(updatedFalse.changed).toBe(true);
    expect(updatedFalse.content).toBe(
      'features.shell_tool = true\nfeatures.hooks = true # enable via vigil\n',
    );
    expect(updatedFalse.content).not.toMatch(/\[features\]/u);
  });

  it('修复历史损坏：既有顶层 features.* 又有重复追加的 [features] 表头时安全合并回顶层', () => {
    const broken = [
      'model = "gpt-5"',
      'features.shell_tool = true',
      '',
      '[features]',
      'hooks = true',
      'unified_exec = true',
      '',
    ].join('\n');

    const healed = updateCodexConfigTomlFeaturesHooks(broken);
    expect(healed.changed).toBe(true);
    expect(healed.content).not.toMatch(/^\s*\[features\]/mu);
    expect(healed.content).toContain('features.shell_tool = true');
    expect(healed.content).toContain('features.unified_exec = true');
    expect(healed.content).toContain('features.hooks = true');
  });

  it('修复历史损坏：存在多个重复 [features] 表头时安全合并为单一 [features] 并保留所有键', () => {
    const duplicated = [
      'model = "gpt-5"',
      '',
      '[features]',
      'shell_tool = true',
      '',
      '[mcp_servers.demo]',
      'command = "echo"',
      '',
      '[features]',
      'unified_exec = true',
      'hooks = false',
      '',
    ].join('\n');

    const healed = updateCodexConfigTomlFeaturesHooks(duplicated);
    expect(healed.changed).toBe(true);
    expect(healed.content.match(/^\s*\[features\]/gmu)).toHaveLength(1);
    expect(healed.content).toContain('hooks = true');
    expect(healed.content).toContain('shell_tool = true');
    expect(healed.content).toContain('unified_exec = true');
    expect(healed.content).toContain('[mcp_servers.demo]');

    const idempotent = updateCodexConfigTomlFeaturesHooks(healed.content);
    expect(idempotent.changed).toBe(false);
  });

  it('已有 [features] 带注释/空格拼写时原地更新且不重复建表', () => {
    const raw = [
      '[ features ] # custom spacing & comment',
      'shell_tool = true',
      'hooks = false # disabled',
      '',
    ].join('\n');

    const res = updateCodexConfigTomlFeaturesHooks(raw);
    expect(res.changed).toBe(true);
    expect(res.content).toBe(
      '[ features ] # custom spacing & comment\nshell_tool = true\nhooks = true # disabled\n',
    );
  });
});

// ============================================================================
// 3. approvals_reviewer 严格优先级解析（Payload -> Rollout -> Profile -> Top）
// ============================================================================

describe('codex hook hardening — readCodexApprovalsReviewer', () => {
  it('未激活的 [profiles.auto] 不误触发，仅命中当前激活 profile 或顶层配置', () => {
    const onlyInactiveAuto = [
      'model = "gpt-5"',
      '',
      '[profiles.auto]',
      'approvals_reviewer = "guardian_subagent"',
      '',
      '[profiles.safe]',
      'approvals_reviewer = "user"',
      '',
    ].join('\n');
    expect(readCodexApprovalsReviewerFromToml(onlyInactiveAuto)).toBeUndefined();

    const activeSafeOverridesTop = [
      'profile = "safe"',
      'approvals_reviewer = "auto_review"',
      '',
      '[profiles.auto]',
      'approvals_reviewer = "guardian_subagent"',
      '',
      '[profiles.safe]',
      'approvals_reviewer = "user"',
      '',
    ].join('\n');
    expect(readCodexApprovalsReviewerFromToml(activeSafeOverridesTop)).toBe('user');

    const activeAutoProfile = [
      'profile = "auto"',
      '',
      '[profiles.auto]',
      'approvals_reviewer = "guardian_subagent"',
      '',
    ].join('\n');
    expect(readCodexApprovalsReviewerFromToml(activeAutoProfile)).toBe('guardian_subagent');
  });

  it('引号内 # 不误截断，且忽略多行字符串中的伪造 approvals_reviewer', () => {
    const toml = [
      'profile = "work#1" # active profile with hash',
      'prompt_template = """',
      'approvals_reviewer = "auto_review"',
      '"""',
      'note = "keep # intact"',
      '',
      '[profiles."work#1"]',
      'approvals_reviewer = "guardian_subagent" # guarded',
      '',
    ].join('\n');
    expect(readCodexApprovalsReviewerFromToml(toml)).toBe('guardian_subagent');

    const ignoredMultiline = [
      'prompt_template = """',
      'approvals_reviewer = "guardian_subagent"',
      '"""',
      '',
    ].join('\n');
    expect(readCodexApprovalsReviewerFromToml(ignoredMultiline)).toBeUndefined();
  });

  it('严格优先级：Payload > Rollout turn_context (transcript_path / rollout_path) > Active Profile > Top-level', async () => {
    const dir = await makeTempDir();
    const configTomlPath = path.join(dir, 'config.toml');
    const rolloutPath = path.join(dir, 'rollout.jsonl');

    await writeFile(
      configTomlPath,
      ['approvals_reviewer = "auto_review"', ''].join('\n'),
      'utf8',
    );

    // 1) rollout 最新 turn_context 切回 "user" 覆盖 config.toml 的 "auto_review"
    await writeFile(
      rolloutPath,
      [
        JSON.stringify({
          type: 'turn_context',
          payload: { turn_id: 't1', approvals_reviewer: 'guardian_subagent' },
        }),
        JSON.stringify({
          type: 'turn_context',
          payload: { turn_id: 't2', approvals_reviewer: 'user' },
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    expect(
      readCodexApprovalsReviewer(configTomlPath, {
        rollout_path: rolloutPath,
        turn_id: 't2',
      }),
    ).toBe('user');

    // handleCodexHook 不应误静默放行，应正常弹出交互请求
    const requests: InteractionRequest[] = [];
    const hookWithRolloutOverride = await handleCodexHook(
      {
        hook_event_name: 'PermissionRequest',
        session_id: 's-rollout-user',
        rollout_path: rolloutPath,
        turn_id: 't2',
        cwd: dir,
        tool_name: 'Bash',
        tool_input: { command: 'npm test' },
      },
      {
        configTomlPath,
        sendBeacon: () => undefined,
        requestInteraction: async (req) => {
          requests.push(req);
          return { requestId: req.requestId, action: 'allow' };
        },
      },
    );
    expect(requests).toHaveLength(1);
    expect(hookWithRolloutOverride.stdoutJson).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PermissionRequest',
        decision: { behavior: 'allow' },
      },
    });

    // 2) 若 rollout 最新 turn_context 为 guardian_subagent，则即便 config.toml 为 user 也静默交回 Codex
    await writeFile(configTomlPath, 'approvals_reviewer = "user"\n', 'utf8');
    await writeFile(
      rolloutPath,
      JSON.stringify({
        type: 'turn_context',
        payload: { turn_id: 't3', approvals_reviewer: 'guardian_subagent' },
      }) + '\n',
      'utf8',
    );

    let asked = 0;
    const deferredByRollout = await handleCodexHook(
      {
        hook_event_name: 'PermissionRequest',
        session_id: 's-rollout-guard',
        transcript_path: rolloutPath,
        turn_id: 't3',
        cwd: dir,
        tool_name: 'Bash',
        tool_input: { command: 'npm test' },
      },
      {
        configTomlPath,
        sendBeacon: () => undefined,
        requestInteraction: async (req) => {
          asked += 1;
          return { requestId: req.requestId, action: 'allow' };
        },
      },
    );
    expect(asked).toBe(0);
    expect(deferredByRollout.stdoutJson).toBeUndefined();

    // 3) Payload 自带 approvals_reviewer 优先级最高
    expect(
      readCodexApprovalsReviewer(configTomlPath, {
        approvals_reviewer: 'user',
        transcript_path: rolloutPath,
        turn_id: 't3',
      }),
    ).toBe('user');
  });
});

// ============================================================================
// 4. always_allow 持久化：Shell 前缀规则 + MCP 工具审批
// ============================================================================

describe('codex hook hardening — always_allow 规则生成与写盘', () => {
  it('extractSafePrefixTokens 正确提取多词命令前缀并拒绝环境变量前置与复合操作符', () => {
    expect(extractSafePrefixTokens('git commit -m "hello world"')).toEqual(['git', 'commit']);
    expect(extractSafePrefixTokens('git commit -m "fix: a && b"')).toEqual(['git', 'commit']);
    expect(extractSafePrefixTokens('npm run test -- -u')).toEqual(['npm', 'run', 'test']);
    expect(extractSafePrefixTokens('ls')).toEqual(['ls']);
    expect(extractSafePrefixTokens('ls -la /tmp')).toEqual(['ls']);
    expect(extractSafePrefixTokens('python3 ./scripts/check.py')).toEqual(['python3']);
    expect(extractSafePrefixTokens('vitest run tests/a.test.ts')).toEqual(['vitest', 'run']);

    // 显式拒绝前置环境变量与复合/管道/重定向/子壳命令
    expect(extractSafePrefixTokens('FOO=1 rm -rf')).toBeUndefined();
    expect(extractSafePrefixTokens('FOO=bar npm test')).toBeUndefined();
    expect(extractSafePrefixTokens('env FOO=1 rm -rf')).toBeUndefined();
    expect(extractSafePrefixTokens('a && b')).toBeUndefined();
    expect(extractSafePrefixTokens('echo hi | grep hi')).toBeUndefined();
    expect(extractSafePrefixTokens('echo hi; ls')).toBeUndefined();
    expect(extractSafePrefixTokens('echo hi > out.txt')).toBeUndefined();
    expect(extractSafePrefixTokens('echo "$(whoami)"')).toBeUndefined();
    expect(extractSafePrefixTokens('echo `whoami`')).toBeUndefined();
  });

  it('always_allow 对安全命令写入 rules/vigil.rules，对危险命令与 apply_patch 仅放行不写盘', async () => {
    const dir = await makeTempDir();
    const rulesPath = path.join(dir, 'rules', 'vigil.rules');
    const configTomlPath = path.join(dir, 'config.toml');

    // git commit -m "hello world" -> 写入 ["git", "commit"]
    await handleCodexHook(
      {
        hook_event_name: 'PermissionRequest',
        session_id: 's1',
        cwd: dir,
        tool_name: 'Bash',
        tool_input: { command: 'git commit -m "hello world"' },
      },
      {
        rulesPath,
        configTomlPath,
        sendBeacon: () => undefined,
        requestInteraction: async (req) => ({ requestId: req.requestId, action: 'always_allow' }),
      },
    );

    // npm run test -- -u -> 写入 ["npm", "run", "test"]
    await handleCodexHook(
      {
        hook_event_name: 'PermissionRequest',
        session_id: 's1',
        cwd: dir,
        tool_name: 'Bash',
        tool_input: { command: 'npm run test -- -u' },
      },
      {
        rulesPath,
        configTomlPath,
        sendBeacon: () => undefined,
        requestInteraction: async (req) => ({ requestId: req.requestId, action: 'always_allow' }),
      },
    );

    const rulesAfterSafe = await readFile(rulesPath, 'utf8');
    expect(rulesAfterSafe.startsWith('# vigil-managed: codex-prefix-rule\n')).toBe(true);
    expect(rulesAfterSafe.match(/^# vigil-managed:/gmu)).toHaveLength(1);
    expect(rulesAfterSafe).toContain('prefix_rule(pattern = ["git", "commit"], decision = "allow")');
    expect(rulesAfterSafe).toContain('prefix_rule(pattern = ["npm", "run", "test"], decision = "allow")');

    // FOO=1 rm -rf 与 a && b 不应写盘，但仍正常返回 allow
    for (const unsafeCmd of ['FOO=1 rm -rf', 'a && b']) {
      const res = await handleCodexHook(
        {
          hook_event_name: 'PermissionRequest',
          session_id: 's1',
          cwd: dir,
          tool_name: 'Bash',
          tool_input: { command: unsafeCmd },
        },
        {
          rulesPath,
          configTomlPath,
          sendBeacon: () => undefined,
          requestInteraction: async (req) => ({ requestId: req.requestId, action: 'always_allow' }),
        },
      );
      expect(res.stdoutJson).toEqual({
        hookSpecificOutput: {
          hookEventName: 'PermissionRequest',
          decision: { behavior: 'allow' },
        },
      });
    }
    expect(await readFile(rulesPath, 'utf8')).toBe(rulesAfterSafe);

    // apply_patch 正常返回 allow（由 Daemon InteractionBroker 负责会话豁免）
    const patchRes = await handleCodexHook(
      {
        hook_event_name: 'PermissionRequest',
        session_id: 's1',
        cwd: dir,
        tool_name: 'apply_patch',
        tool_input: { input: '*** Update File: src/a.ts' },
      },
      {
        rulesPath,
        configTomlPath,
        sendBeacon: () => undefined,
        requestInteraction: async (req) => ({ requestId: req.requestId, action: 'always_allow' }),
      },
    );
    expect(patchRes.stdoutJson).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PermissionRequest',
        decision: { behavior: 'allow' },
      },
    });
  });

  it('always_allow 对已声明 MCP 工具（含 - 与 _ 规范化匹配）将 approval_mode = "approve" 写入 config.toml，未声明 MCP 不污染配置', async () => {
    const dir = await makeTempDir();
    const configTomlPath = path.join(dir, 'config.toml');

    const initialToml = [
      '# Codex MCP config',
      'model = "gpt-5"',
      '',
      '[mcp_servers.my-srv]',
      'command = "npx"',
      'args = ["-y", "my-srv"]',
      '',
      '[mcp_servers.orphan_no_transport]',
      'enabled = true',
      '',
    ].join('\n');
    await writeFile(configTomlPath, initialToml, 'utf8');

    expect(findDeclaredCodexMcpServerId(initialToml, 'my_srv')).toBe('my-srv');
    expect(findDeclaredCodexMcpServerId(initialToml, 'orphan_no_transport')).toBeUndefined();

    const mcpRes = await handleCodexHook(
      {
        hook_event_name: 'PermissionRequest',
        session_id: 's-mcp',
        cwd: dir,
        tool_name: 'mcp__my_srv__query',
        tool_input: { q: 'status' },
      },
      {
        configTomlPath,
        sendBeacon: () => undefined,
        requestInteraction: async (req) => ({ requestId: req.requestId, action: 'always_allow' }),
      },
    );
    expect(mcpRes.stdoutJson).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PermissionRequest',
        decision: { behavior: 'allow' },
      },
    });

    const updatedToml = await readFile(configTomlPath, 'utf8');
    expect(updatedToml).toContain('# Codex MCP config');
    expect(updatedToml).toContain('[mcp_servers.my-srv]');
    expect(updatedToml).toContain('[mcp_servers.my-srv.tools.query]\napproval_mode = "approve"');

    // 未声明 transport 的 MCP 工具仅返回 allow，不写入 config.toml
    const undeclaredRes = await handleCodexHook(
      {
        hook_event_name: 'PermissionRequest',
        session_id: 's-mcp',
        cwd: dir,
        tool_name: 'mcp__orphan_no_transport__run',
        tool_input: {},
      },
      {
        configTomlPath,
        sendBeacon: () => undefined,
        requestInteraction: async (req) => ({ requestId: req.requestId, action: 'always_allow' }),
      },
    );
    expect(undeclaredRes.stdoutJson).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PermissionRequest',
        decision: { behavior: 'allow' },
      },
    });
    expect(await readFile(configTomlPath, 'utf8')).toBe(updatedToml);
  });
});

// ============================================================================
// 5. JSONC 注释保留与 Symlink 保护
// ============================================================================

describe('codex hook hardening — JSONC 与 Symlink 保护', () => {
  it('hooks.json 支持 JSONC 注释与尾逗号，安装与卸载完整保留原注释与排版', async () => {
    const dir = await makeTempDir();
    const hooksPath = path.join(dir, 'hooks.json');
    const configTomlPath = path.join(dir, 'config.toml');
    const cliDistPath = '/opt/vigil/dist/app/cli.js';

    const originalJsonc = [
      '{',
      '  // 顶层自定义配置注释',
      '  "env": {',
      '    "KEEP": "yes",',
      '  },',
      '  /* 第三方 hooks */',
      '  "hooks": {',
      '    "Stop": [',
      '      {',
      '        "hooks": [{ "type": "command", "command": "notify-send done" }]',
      '      },',
      '    ],',
      '  },',
      '}',
      '',
    ].join('\n');
    await writeFile(hooksPath, originalJsonc, 'utf8');

    expect(isCodexHookInstalled({ hooksPath })).toBe(false);

    const installed = await installCodexHook({
      hooksPath,
      configTomlPath,
      cliDistPath,
      nodeExecutable: '/usr/local/bin/node',
    });
    expect(installed.installed).toBe(true);
    expect(installed.changed).toBe(true);
    expect(isCodexHookInstalled({ hooksPath })).toBe(true);

    const afterInstall = await readFile(hooksPath, 'utf8');
    expect(afterInstall).toContain('// 顶层自定义配置注释');
    expect(afterInstall).toContain('/* 第三方 hooks */');
    expect(afterInstall).toContain('"KEEP": "yes"');
    expect(afterInstall).toContain('notify-send done');
    expect(afterInstall).toContain('/usr/local/bin/node /opt/vigil/dist/app/cli.js hook codex');

    const uninstalled = await installCodexHook({
      hooksPath,
      configTomlPath,
      cliDistPath,
      nodeExecutable: '/usr/local/bin/node',
      uninstall: true,
    });
    expect(uninstalled.installed).toBe(false);
    expect(uninstalled.changed).toBe(true);

    const afterUninstall = await readFile(hooksPath, 'utf8');
    expect(afterUninstall).toContain('// 顶层自定义配置注释');
    expect(afterUninstall).toContain('notify-send done');
    expect(afterUninstall).not.toContain('hook codex');
  });

  it('Symlink 保护：hooks.json / config.toml / rules/vigil.rules 为软链接时写入穿透到真实目标而不切断软链接', async () => {
    const dir = await makeTempDir();
    const dotfilesDir = path.join(dir, 'dotfiles');
    const codexDir = path.join(dir, 'codex');
    await mkdir(dotfilesDir, { recursive: true });
    await mkdir(path.join(codexDir, 'rules'), { recursive: true });

    const realHooks = path.join(dotfilesDir, 'hooks.json');
    const realToml = path.join(dotfilesDir, 'config.toml');
    const realRules = path.join(dotfilesDir, 'vigil.rules');

    await writeFile(realHooks, '{\n  // dotfile hooks\n  "hooks": {}\n}\n', 'utf8');
    await writeFile(
      realToml,
      '# dotfile config\n[mcp_servers.alpha]\ncommand = "npx"\n',
      'utf8',
    );
    await writeFile(realRules, '# dotfile rules\n', 'utf8');

    const hooksLink = path.join(codexDir, 'hooks.json');
    const tomlLink = path.join(codexDir, 'config.toml');
    const rulesLink = path.join(codexDir, 'rules', 'vigil.rules');

    await symlink(realHooks, hooksLink);
    await symlink(realToml, tomlLink);
    await symlink(realRules, rulesLink);

    // 1) 安装 hooks（同时写 hooks.json 与 config.toml）
    await installCodexHook({
      hooksPath: hooksLink,
      configTomlPath: tomlLink,
      cliDistPath: '/opt/vigil/dist/app/cli.js',
      nodeExecutable: '/usr/local/bin/node',
    });

    // 2) always_allow 写 shell 规则与 MCP 审批
    await handleCodexHook(
      {
        hook_event_name: 'PermissionRequest',
        session_id: 's-sym',
        cwd: dir,
        tool_name: 'Bash',
        tool_input: { command: 'git status' },
      },
      {
        configTomlPath: tomlLink,
        rulesPath: rulesLink,
        sendBeacon: () => undefined,
        requestInteraction: async (req) => ({ requestId: req.requestId, action: 'always_allow' }),
      },
    );

    await handleCodexHook(
      {
        hook_event_name: 'PermissionRequest',
        session_id: 's-sym',
        cwd: dir,
        tool_name: 'mcp__alpha__ping',
        tool_input: {},
      },
      {
        configTomlPath: tomlLink,
        rulesPath: rulesLink,
        sendBeacon: () => undefined,
        requestInteraction: async (req) => ({ requestId: req.requestId, action: 'always_allow' }),
      },
    );

    // 验证三个路径仍为 symlink 且指向原真实文件
    expect((await lstat(hooksLink)).isSymbolicLink()).toBe(true);
    expect((await lstat(tomlLink)).isSymbolicLink()).toBe(true);
    expect((await lstat(rulesLink)).isSymbolicLink()).toBe(true);
    expect(await readlink(hooksLink)).toBe(realHooks);
    expect(await readlink(tomlLink)).toBe(realToml);
    expect(await readlink(rulesLink)).toBe(realRules);

    // 验证真实目标文件内容已更新
    expect(await readFile(realHooks, 'utf8')).toContain('// dotfile hooks');
    expect(await readFile(realHooks, 'utf8')).toContain('/usr/local/bin/node');
    const realTomlContent = await readFile(realToml, 'utf8');
    expect(realTomlContent).toContain('hooks = true');
    expect(realTomlContent).toContain('[mcp_servers.alpha.tools.ping]\napproval_mode = "approve"');
    expect(await readFile(realRules, 'utf8')).toContain(
      'prefix_rule(pattern = ["git", "status"], decision = "allow")',
    );
  });
});

// ============================================================================
// 6. 彻底卸载清理（vigil.rules + config.toml [features] hooks 回滚）
// ============================================================================

describe('codex hook hardening — 卸载清理 rules/vigil.rules 与回滚 config.toml', () => {
  it('removeCodexConfigTomlFeaturesHooks 安全移除 hooks = true 并保留其他 [features] 与注释', () => {
    // 1) 仅含 [features]\nhooks = true 时连同空表头一并清理
    const appendedOnly = [
      'model = "gpt-5"',
      '',
      '[features]',
      'hooks = true',
      '',
    ].join('\n');
    const cleanedAppended = removeCodexConfigTomlFeaturesHooks(appendedOnly);
    expect(cleanedAppended.changed).toBe(true);
    expect(cleanedAppended.content).toBe('model = "gpt-5"\n');

    // 2) [features] 内含其他键与注释时，仅删 hooks = true 行
    const withPeersAndComments = [
      '# header comment',
      'model = "gpt-5"',
      '',
      '[features]',
      '# user flag comment',
      'shell_tool = true',
      'hooks = true',
      'unified_exec = true',
      '',
      '[mcp_servers.demo]',
      'command = "npx"',
      '',
    ].join('\n');
    const cleanedPeers = removeCodexConfigTomlFeaturesHooks(withPeersAndComments);
    expect(cleanedPeers.changed).toBe(true);
    expect(cleanedPeers.content).toBe(
      [
        '# header comment',
        'model = "gpt-5"',
        '',
        '[features]',
        '# user flag comment',
        'shell_tool = true',
        'unified_exec = true',
        '',
        '[mcp_servers.demo]',
        'command = "npx"',
        '',
      ].join('\n'),
    );

    // 3) 多行字符串内的 [features]\nhooks = true 绝不误删
    const inMultiline = [
      'prompt = """',
      '[features]',
      'hooks = true',
      '"""',
      '',
    ].join('\n');
    expect(removeCodexConfigTomlFeaturesHooks(inMultiline)).toEqual({
      content: inMultiline,
      changed: false,
    });
  });

  it('uninstall: true 默认清理 vigil.rules，并在 rollbackFeaturesHooks: true 时安全回滚 config.toml', async () => {
    const codexRoot = await makeTempDir('vigil-codex-uninstall-');
    const configTomlPath = path.join(codexRoot, 'config.toml');
    const rulesPath = path.join(codexRoot, 'rules', 'vigil.rules');

    await writeFile(configTomlPath, 'model = "gpt-5"\n# keep comment\n', 'utf8');
    await installCodexHook({
      codexRoot,
      cliDistPath: '/opt/vigil/dist/app/cli.js',
      nodeExecutable: '/usr/local/bin/node',
    });

    // 通过 always_allow 写入 vigil.rules
    await handleCodexHook(
      {
        hook_event_name: 'PermissionRequest',
        session_id: 's-clean',
        cwd: codexRoot,
        tool_name: 'Bash',
        tool_input: { command: 'git status' },
      },
      {
        codexRoot,
        sendBeacon: () => undefined,
        requestInteraction: async (req) => ({ requestId: req.requestId, action: 'always_allow' }),
      },
    );
    expect(existsSync(rulesPath)).toBe(true);
    expect(await readFile(rulesPath, 'utf8')).toContain('# vigil-managed: codex-prefix-rule');
    expect(await readFile(configTomlPath, 'utf8')).toContain('[features]\nhooks = true');

    // 先验证 removeManagedRulesFile: false 与 rollbackFeaturesHooks: false 不碰 rules 与 config.toml
    const partialUninstall = await installCodexHook({
      codexRoot,
      cliDistPath: '/opt/vigil/dist/app/cli.js',
      uninstall: true,
      removeManagedRulesFile: false,
      rollbackFeaturesHooks: false,
    });
    expect(partialUninstall.installed).toBe(false);
    expect(partialUninstall.rulesFileRemoved).toBe(false);
    expect(partialUninstall.featuresHooksRolledBack).toBe(false);
    expect(existsSync(rulesPath)).toBe(true);
    expect(await readFile(configTomlPath, 'utf8')).toContain('hooks = true');

    // 再执行完整清理：删除 vigil.rules 并回滚 config.toml
    const fullUninstall = await installCodexHook({
      codexRoot,
      cliDistPath: '/opt/vigil/dist/app/cli.js',
      uninstall: true,
      rollbackFeaturesHooks: true,
    });
    expect(fullUninstall.installed).toBe(false);
    expect(fullUninstall.changed).toBe(true);
    expect(fullUninstall.rulesFileRemoved).toBe(true);
    expect(fullUninstall.featuresHooksRolledBack).toBe(true);
    expect(existsSync(rulesPath)).toBe(false);
    expect(await readFile(configTomlPath, 'utf8')).toBe('model = "gpt-5"\n# keep comment\n');

    // 非 Vigil 托管的自定义 rules 文件不会被误删
    await mkdir(path.dirname(rulesPath), { recursive: true });
    await writeFile(rulesPath, '# user custom starlark notes\n', 'utf8');
    const safeSkip = await installCodexHook({
      codexRoot,
      cliDistPath: '/opt/vigil/dist/app/cli.js',
      uninstall: true,
    });
    expect(safeSkip.rulesFileRemoved).toBe(false);
    expect(existsSync(rulesPath)).toBe(true);
  });
});

// ============================================================================
// 7. PreToolUse 全放行路径 runtimeHint + softSteering + fileGuard warn 合并
// ============================================================================

describe('codex hook — PreToolUse 全放行路径 runtimeHint 合并', () => {
  it('combineAdditionalContext 过滤空串并去重拼接', () => {
    expect(combineAdditionalContext(undefined, '', '  ', undefined)).toBeUndefined();
    expect(combineAdditionalContext('A', 'A', 'B', '  A  ')).toBe('A\nB');
  });

  it('PreToolUse 写文件直接放行（含 edit_file/write_file/apply_patch）在 softSteering + fileGuard warn + runtimeHint 同时存在时完整拼接且不重复发 tool_start', async () => {
    const fakeHome = await makeTempDir('vigil-codex-hint-');
    const steeringDir = path.join(fakeHome, '.agentpulse', 'steering');
    const configTomlPath = path.join(fakeHome, 'missing-config.toml');
    const headlessCwd = path.join(
      fakeHome,
      'multica_workspaces',
      'ws-44444444',
      'task44',
      'workdir',
    );
    await mkdir(headlessCwd, { recursive: true });

    enqueueHeadlessSteeringSync({
      cwd: headlessCwd,
      sessionId: 'cx-hint-1',
      mode: 'soft_inject',
      message: '请只改动 domain 层',
      steeringDir,
    });

    const beacons: BeaconEvent[] = [];
    const patchRes = await handleCodexHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'cx-hint-1',
        cwd: headlessCwd,
        tool_name: 'apply_patch',
        tool_input: {
          input: [
            '*** Begin Patch',
            '*** Update File: src/app/demo.ts',
            '@@ -1 +1 @@',
            '-const a = 1;',
            '+console.log(a);',
            '*** End Patch',
          ].join('\n'),
        },
      },
      {
        homeDir: fakeHome,
        steeringDir,
        configTomlPath,
        policy: {
          version: 1,
          commandGuards: [],
          deliveryContracts: [],
          codeRules: [
            {
              id: 'warn-console',
              files: ['src/**'],
              forbidPattern: '\\bconsole\\.log\\(',
              severity: 'amber',
              reason: '避免残留 console.log',
            },
          ],
        },
        sendBeaconWithHint: (ev): RuntimeGuardrailHint => {
          beacons.push(ev);
          return {
            kind: 'file_conflict',
            message: '[Vigil 并发协同提醒] 另一个会话正在修改 demo.ts',
          };
        },
      },
    );

    expect(beacons).toHaveLength(1);
    expect(beacons[0]?.kind).toBe('tool_start');
    const ctxText = (patchRes.stdoutJson?.hookSpecificOutput as { additionalContext?: string })
      ?.additionalContext;
    expect(ctxText).toBeDefined();
    expect(ctxText).toContain('请只改动 domain 层');
    expect(ctxText).toContain('代码规范提醒：');
    expect(ctxText).not.toContain('warn-console');
    expect(ctxText).toContain('[Vigil 并发协同提醒] 另一个会话正在修改 demo.ts');

    // 其他文件写工具（如 write_file）同样接收 runtimeHint
    const writeRes = await handleCodexHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'cx-hint-1',
        cwd: fakeHome,
        tool_name: 'write_file',
        tool_input: { filePath: path.join(fakeHome, 'src', 'other.ts'), content: 'export const x = 1;' },
      },
      {
        homeDir: fakeHome,
        configTomlPath,
        policy: { version: 1, commandGuards: [], deliveryContracts: [], codeRules: [] },
        sendBeaconWithHint: (): RuntimeGuardrailHint => ({
          kind: 'file_conflict',
          message: '[Vigil 并发协同提醒] 另一个会话正在修改 other.ts',
        }),
      },
    );
    expect(writeRes.stdoutJson).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        additionalContext: '[Vigil 并发协同提醒] 另一个会话正在修改 other.ts',
      },
    });
  });

  it('PreToolUse shell 放行与审批 allow / always_allow / fallback_native 均合并 runtimeHint 与 softSteering', async () => {
    const fakeHome = await makeTempDir('vigil-codex-shell-hint-');
    const steeringDir = path.join(fakeHome, '.agentpulse', 'steering');
    const configTomlPath = path.join(fakeHome, 'missing-config.toml');
    const headlessCwd = path.join(
      fakeHome,
      'multica_workspaces',
      'ws-55555555',
      'task55',
      'workdir',
    );
    await mkdir(headlessCwd, { recursive: true });

    const policy = {
      version: 1,
      commandGuards: [
        {
          id: 'confirm-deploy',
          pattern: '^deploy\\b',
          action: 'confirm' as const,
          reason: '需确认部署命令',
        },
      ],
      deliveryContracts: [],
      codeRules: [],
    };
    const hintMessage = '[Vigil 历史避坑召回] 上次构建需先执行 npm run build:workspaces';

    // 1) 普通 shell 放行
    enqueueHeadlessSteeringSync({
      cwd: headlessCwd,
      sessionId: 'cx-sh-1',
      mode: 'soft_inject',
      message: '先跑单测',
      steeringDir,
    });
    const shellAllow = await handleCodexHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'cx-sh-1',
        cwd: headlessCwd,
        tool_name: 'Bash',
        tool_input: { command: 'npm test' },
      },
      {
        homeDir: fakeHome,
        steeringDir,
        configTomlPath,
        policy,
        sendBeaconWithHint: () => ({ kind: 'trap_recall', message: hintMessage }),
      },
    );
    expect(shellAllow.stdoutJson).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        additionalContext: expect.stringContaining('先跑单测'),
      },
    });
    expect(
      (shellAllow.stdoutJson?.hookSpecificOutput as { additionalContext?: string })?.additionalContext,
    ).toContain(hintMessage);

    // 2) 审批 allow / always_allow / timeout(fallback_native)
    for (const action of ['allow', 'always_allow', 'fallback_native'] as const) {
      enqueueHeadlessSteeringSync({
        cwd: headlessCwd,
        sessionId: 'cx-sh-1',
        mode: 'soft_inject',
        message: `约束-${action}`,
        steeringDir,
      });
      const res = await handleCodexHook(
        {
          hook_event_name: 'PreToolUse',
          session_id: 'cx-sh-1',
          cwd: headlessCwd,
          tool_name: 'Bash',
          tool_input: { command: 'deploy prod' },
        },
        {
          homeDir: fakeHome,
          steeringDir,
          configTomlPath,
          codexRoot: fakeHome,
          policy,
          sendBeaconWithHint: () => ({ kind: 'trap_recall', message: hintMessage }),
          requestInteraction: async (req) => ({ requestId: req.requestId, action }),
        },
      );
      const out = res.stdoutJson?.hookSpecificOutput as {
        permissionDecision?: string;
        additionalContext?: string;
      };
      if (action === 'fallback_native') {
        expect(out?.permissionDecision).toBeUndefined();
      } else {
        expect(out?.permissionDecision).toBe('allow');
      }
      expect(out?.additionalContext).toContain(`约束-${action}`);
      expect(out?.additionalContext).toContain(hintMessage);
    }
  });
});

// ============================================================================
// 8. Codex 0.180+ Hook Trust Gate（trusted_hash、3s 超时收敛、自动修复、git_push_release）
// ============================================================================

class NoopMockTailer implements WatchableIngestionPort {
  async start(_onBatch: (batch: LiveFactsBatch) => void): Promise<void> {}
  async stop(): Promise<void> {}
  watchFile(_filePath: string): void {}
}

describe('codex hook hardening — Codex 0.180+ Hook Trust Gate & git_push_release', () => {
  it('computeCodexHookTrustedHash 逐位复现真实 Codex 0.180 hooks/list 哈希并正确处理 timeout clamp 与 matcher 规则', () => {
    // 1) 与本机 catpaw-pilot otel-codex-hook 在 Codex 0.180 app-server hooks/list 返回的真实哈希完全一致
    expect(
      computeCodexHookTrustedHash('SessionStart', {
        matcher: '*',
        hooks: [
          {
            type: 'command',
            command: '/Users/qianyuchen/.catpaw-pilot/hooks/codex-loongsuite-pilot-hook.sh session-start',
          },
        ],
      }),
    ).toBe('sha256:f4db1275137550b896e133d16e105b334943f06e162951ae1a8b9f6dc000b8b0');

    expect(
      computeCodexHookTrustedHash('UserPromptSubmit', {
        matcher: '*',
        hooks: [
          {
            type: 'command',
            command: '/Users/qianyuchen/.catpaw-pilot/hooks/codex-loongsuite-pilot-hook.sh user-prompt-submit',
          },
        ],
      }),
    ).toBe('sha256:a6ef5884d5dd524146d0bf053746082a4921d3c07c5d925830f79c522d29cb1e');

    expect(
      computeCodexHookTrustedHash('Stop', {
        matcher: '*',
        hooks: [
          {
            type: 'command',
            command: '/Users/qianyuchen/.catpaw-pilot/hooks/codex-loongsuite-pilot-hook.sh stop',
          },
        ],
      }),
    ).toBe('sha256:56eb35780031190d25169746da0b9abb97ddc5ad05a617a6470314425be31d66');

    // 2) UserPromptSubmit / Stop 忽略 matcher 字段
    const stopWithMatcher = computeCodexHookTrustedHash('Stop', {
      matcher: 'Bash',
      hooks: [{ type: 'command', command: 'echo stop', timeout: 5 }],
    });
    const stopWithoutMatcher = computeCodexHookTrustedHash('Stop', {
      hooks: [{ type: 'command', command: 'echo stop', timeout: 5 }],
    });
    expect(stopWithMatcher).toBe(stopWithoutMatcher);

    // 3) SessionStart 保留 matcher 字段（与 matcherless 事件区分）
    const sessionWithMatcher = computeCodexHookTrustedHash('SessionStart', {
      matcher: '*',
      hooks: [{ type: 'command', command: 'echo start', timeout: 5 }],
    });
    const sessionWithoutMatcher = computeCodexHookTrustedHash('SessionStart', {
      hooks: [{ type: 'command', command: 'echo start', timeout: 5 }],
    });
    expect(sessionWithMatcher).not.toBe(sessionWithoutMatcher);

    // 4) SessionEnd 与 Interrupt 将 timeout 收敛到 3s（5s 与 3s 哈希完全一致，0s 夹紧到 1s）
    for (const ev of ['SessionEnd', 'Interrupt'] as const) {
      const hash5 = computeCodexHookTrustedHash(ev, {
        hooks: [{ type: 'command', command: 'echo end', timeout: 5 }],
      });
      const hash3 = computeCodexHookTrustedHash(ev, {
        hooks: [{ type: 'command', command: 'echo end', timeout: 3 }],
      });
      const hash0 = computeCodexHookTrustedHash(ev, {
        hooks: [{ type: 'command', command: 'echo end', timeout: 0 }],
      });
      const hash1 = computeCodexHookTrustedHash(ev, {
        hooks: [{ type: 'command', command: 'echo end', timeout: 1 }],
      });
      expect(hash5).toBe(hash3);
      expect(hash0).toBe(hash1);
      expect(hash3).not.toBe(hash1);
    }

    // 5) PreToolUse 保留 timeout = 86400 且 default additionalContextLimit = 2500 不影响哈希
    const preDefaultAcl = computeCodexHookTrustedHash('PreToolUse', {
      hooks: [{ type: 'command', command: '/usr/bin/node /opt/cli.js hook codex', timeout: 86400 }],
    });
    const preExplicit2500 = computeCodexHookTrustedHash('PreToolUse', {
      hooks: [
        {
          type: 'command',
          command: '/usr/bin/node /opt/cli.js hook codex',
          timeout: 86400,
          additionalContextLimit: 2500,
        },
      ],
    });
    const preCustomAcl = computeCodexHookTrustedHash('PreToolUse', {
      hooks: [
        {
          type: 'command',
          command: '/usr/bin/node /opt/cli.js hook codex',
          timeout: 86400,
          additionalContextLimit: 4000,
        },
      ],
    });
    expect(preDefaultAcl).toBe(preExplicit2500);
    expect(preCustomAcl).not.toBe(preDefaultAcl);
  });

  it('installCodexHook 写入全部 12 个事件信任哈希（第三方占 group 0 时正确计为 group 1），收敛 SessionEnd/Interrupt 为 3s，幂等且保留第三方 otel 信任块', async () => {
    const dir = await makeTempDir('vigil-codex-trust-');
    const hooksPath = path.join(dir, 'hooks.json');
    const configTomlPath = path.join(dir, 'config.toml');
    const cliDistPath = '/opt/vigil/dist/app/cli.js';
    const customNode = '/opt/homebrew/bin/node';

    const thirdPartyTrustBlock = [
      '# BEGIN otel-codex-hook trust',
      `[hooks.state.${JSON.stringify(`${path.resolve(hooksPath)}:session_start:0:0`)}]`,
      'trusted_hash = "sha256:f4db1275137550b896e133d16e105b334943f06e162951ae1a8b9f6dc000b8b0"',
      '',
      `[hooks.state.${JSON.stringify(`${path.resolve(hooksPath)}:user_prompt_submit:0:0`)}]`,
      'trusted_hash = "sha256:a6ef5884d5dd524146d0bf053746082a4921d3c07c5d925830f79c522d29cb1e"',
      '',
      `[hooks.state.${JSON.stringify(`${path.resolve(hooksPath)}:stop:0:0`)}]`,
      'trusted_hash = "sha256:56eb35780031190d25169746da0b9abb97ddc5ad05a617a6470314425be31d66"',
      '',
      '# END otel-codex-hook trust',
    ].join('\n');

    await writeFile(
      hooksPath,
      JSON.stringify(
        {
          hooks: {
            SessionStart: [
              {
                matcher: '*',
                hooks: [
                  {
                    type: 'command',
                    command: '/Users/qianyuchen/.catpaw-pilot/hooks/codex-loongsuite-pilot-hook.sh session-start',
                  },
                ],
              },
            ],
            UserPromptSubmit: [
              {
                matcher: '*',
                hooks: [
                  {
                    type: 'command',
                    command: '/Users/qianyuchen/.catpaw-pilot/hooks/codex-loongsuite-pilot-hook.sh user-prompt-submit',
                  },
                ],
              },
            ],
            Stop: [
              {
                matcher: '*',
                hooks: [
                  {
                    type: 'command',
                    command: '/Users/qianyuchen/.catpaw-pilot/hooks/codex-loongsuite-pilot-hook.sh stop',
                  },
                ],
              },
            ],
          },
        },
        null,
        2,
      ),
      'utf8',
    );
    await writeFile(
      configTomlPath,
      ['model = "gpt-5"', '', thirdPartyTrustBlock, ''].join('\n'),
      'utf8',
    );

    const installed = await installCodexHook({
      hooksPath,
      configTomlPath,
      cliDistPath,
      nodeExecutable: customNode,
    });
    expect(installed.installed).toBe(true);
    expect(installed.changed).toBe(true);

    // 验证 SessionEnd 与 Interrupt timeout 已收敛为 3s
    const parsedHooks = JSON.parse(await readFile(hooksPath, 'utf8')) as {
      hooks: Record<string, Array<{ hooks: Array<{ command: string; timeout?: number }> }>>;
    };
    expect(parsedHooks.hooks.SessionEnd?.[0]?.hooks[0]?.timeout).toBe(3);
    expect(parsedHooks.hooks.Interrupt?.[0]?.hooks[0]?.timeout).toBe(3);
    expect(parsedHooks.hooks.PreToolUse?.[0]?.hooks[0]?.timeout).toBe(86400);

    // 验证全部 12 条 Vigil trust entries 均已写入且 groupIndex 正确
    const trustEntries = collectVigilCodexHookTrustEntries(hooksPath, parsedHooks.hooks);
    expect(trustEntries).toHaveLength(12);
    const trustKeys = new Set(trustEntries.map((e) => e.key));
    expect(trustKeys.has(buildCodexHookTrustKey(hooksPath, 'SessionStart', 1, 0)!)).toBe(true);
    expect(trustKeys.has(buildCodexHookTrustKey(hooksPath, 'UserPromptSubmit', 1, 0)!)).toBe(true);
    expect(trustKeys.has(buildCodexHookTrustKey(hooksPath, 'Stop', 1, 0)!)).toBe(true);
    expect(trustKeys.has(buildCodexHookTrustKey(hooksPath, 'PreToolUse', 0, 0)!)).toBe(true);
    expect(trustKeys.has(buildCodexHookTrustKey(hooksPath, 'SessionEnd', 0, 0)!)).toBe(true);
    expect(trustKeys.has(buildCodexHookTrustKey(hooksPath, 'Interrupt', 0, 0)!)).toBe(true);

    const afterInstallToml = await readFile(configTomlPath, 'utf8');
    expect(afterInstallToml).toContain(thirdPartyTrustBlock);
    expect(afterInstallToml).toContain('# BEGIN vigil-codex-hook trust');
    expect(afterInstallToml).toContain('# END vigil-codex-hook trust');
    for (const entry of trustEntries) {
      expect(afterInstallToml).toContain(`[hooks.state.${JSON.stringify(entry.key)}]`);
      expect(afterInstallToml).toContain(`trusted_hash = ${JSON.stringify(entry.hash)}`);
    }
    expect(areCodexVigilHooksTrustedSync(hooksPath, configTomlPath)).toBe(true);

    // 幂等重装
    const reinstalled = await installCodexHook({
      hooksPath,
      configTomlPath,
      cliDistPath,
      nodeExecutable: customNode,
    });
    expect(reinstalled.changed).toBe(false);
    expect(await readFile(configTomlPath, 'utf8')).toBe(afterInstallToml);

    // 卸载清理 Vigil trust 块，第三方 otel trust 块逐字节保留
    const uninstalled = await installCodexHook({
      hooksPath,
      configTomlPath,
      cliDistPath,
      nodeExecutable: customNode,
      uninstall: true,
      rollbackFeaturesHooks: false,
    });
    expect(uninstalled.installed).toBe(false);
    expect(uninstalled.changed).toBe(true);
    const afterUninstallToml = await readFile(configTomlPath, 'utf8');
    expect(afterUninstallToml).toContain(thirdPartyTrustBlock);
    expect(afterUninstallToml).not.toContain('# BEGIN vigil-codex-hook trust');
    expect(afterUninstallToml).not.toContain('# END vigil-codex-hook trust');
    expect(afterUninstallToml).not.toContain('pre_tool_use:0:0');
    expect(afterUninstallToml).toContain('hooks = true');
  });

  it('updateCodexConfigTomlHookTrust 清理块外重复/过期同 key 表且不误删第三方表；areCodexVigilHooksTrustedSync 精准检测缺失/过期哈希', async () => {
    const dir = await makeTempDir('vigil-codex-trust-stale-');
    const hooksPath = path.join(dir, 'hooks.json');
    const configTomlPath = path.join(dir, 'config.toml');

    await installCodexHook({
      hooksPath,
      configTomlPath,
      cliDistPath: '/opt/vigil/dist/app/cli.js',
      nodeExecutable: '/usr/local/bin/node',
    });
    expect(areCodexVigilHooksTrustedSync(hooksPath, configTomlPath)).toBe(true);

    // 1) 篡改某条 trusted_hash -> 返回 false
    const goodToml = await readFile(configTomlPath, 'utf8');
    const tamperedToml = goodToml.replace(/trusted_hash = "sha256:[0-9a-f]+"/u, 'trusted_hash = "sha256:0000"');
    await writeFile(configTomlPath, tamperedToml, 'utf8');
    expect(areCodexVigilHooksTrustedSync(hooksPath, configTomlPath)).toBe(false);

    // 2) 还原后修改 hooks.json 的命令 -> 返回 false
    await writeFile(configTomlPath, goodToml, 'utf8');
    const goodHooks = await readFile(hooksPath, 'utf8');
    await writeFile(hooksPath, goodHooks.replace('/opt/vigil/dist/app/cli.js', '/opt/other/dist/app/cli.js'), 'utf8');
    expect(areCodexVigilHooksTrustedSync(hooksPath, configTomlPath)).toBe(false);

    // 3) updateCodexConfigTomlHookTrust 清除块外与目标 key 相同的旧表，保留第三方 key
    const preKey = buildCodexHookTrustKey(hooksPath, 'PreToolUse', 0, 0)!;
    const thirdKey = `${path.resolve(hooksPath)}:session_start:0:0`;
    const withDupAndThird = [
      `[hooks.state.${JSON.stringify(thirdKey)}]`,
      'trusted_hash = "sha256:keep-third-party"',
      '',
      `[hooks.state.${JSON.stringify(preKey)}]`,
      'trusted_hash = "sha256:stale-outside"',
      '',
      '[mcp_servers.demo]',
      'command = "npx"',
      '',
    ].join('\n');
    const updated = updateCodexConfigTomlHookTrust(withDupAndThird, hooksPath, [
      { key: preKey, hash: 'sha256:fresh-vigil' },
    ]);
    expect(updated.changed).toBe(true);
    expect(updated.content).toContain(`[hooks.state.${JSON.stringify(thirdKey)}]\ntrusted_hash = "sha256:keep-third-party"`);
    expect(updated.content).not.toContain('sha256:stale-outside');
    expect(updated.content).toContain(`[hooks.state.${JSON.stringify(preKey)}]\ntrusted_hash = "sha256:fresh-vigil"`);
    expect(updated.content).toContain('[mcp_servers.demo]');

    // removeCodexConfigTomlHookTrust 仅移除 Vigil 托管块
    const removed = removeCodexConfigTomlHookTrust(updated.content, hooksPath);
    expect(removed.changed).toBe(true);
    expect(removed.content).toContain('sha256:keep-third-party');
    expect(removed.content).not.toContain('sha256:fresh-vigil');
    expect(removed.content).not.toContain('# BEGIN vigil-codex-hook trust');
  });

  it('SourceRegistry 在 hooks.json 已存在但 config.toml 缺少 trusted_hash 时自动触发修复', async () => {
    const home = await makeTempDir('vigil-codex-autorepair-');
    const codexDir = path.join(home, '.codex');
    const hooksPath = path.join(codexDir, 'hooks.json');
    const configTomlPath = path.join(codexDir, 'config.toml');
    const cliDistPath = '/opt/vigil/dist/app/cli.js';
    await mkdir(codexDir, { recursive: true });

    await installCodexHook({
      hooksPath,
      configTomlPath,
      cliDistPath,
      nodeExecutable: '/usr/local/bin/node',
    });
    // 模拟升级前状态：hooks.json 有 Vigil 条目，但 config.toml 只有 [features] hooks = true 没有 trusted_hash
    await writeFile(configTomlPath, '[features]\nhooks = true\n', 'utf8');
    expect(areCodexVigilHooksTrustedSync(hooksPath, configTomlPath)).toBe(false);

    const registry = new SourceRegistry({
      tailers: {
        pi: new NoopMockTailer(),
        antigravity: new NoopMockTailer(),
        'claude-code': new NoopMockTailer(),
        codex: new NoopMockTailer(),
        workbuddy: new NoopMockTailer(),
      },
      homeDir: home,
      stateDir: path.join(home, '.agentpulse'),
      codexHooksPath: hooksPath,
      cliDistPath,
    });

    const repair = await registry.verifyAndRepairHooks();
    expect(repair.repairedSources).toContain('codex');
    expect(areCodexVigilHooksTrustedSync(hooksPath, configTomlPath)).toBe(true);
  });

  it('handleCodexHook PreToolUse 对 Bash 与 exec_command 的 git push origin test/hook-verify:master 触发 git_push_release 确认并支持拒绝', async () => {
    const dir = await makeTempDir('vigil-codex-gitpush-');
    const configTomlPath = path.join(dir, 'missing-config.toml');
    const guardConfigPath = path.join(dir, 'guard-config.json');
    await writeFile(
      guardConfigPath,
      JSON.stringify({ gitPushAndReleaseGuardEnabled: true }),
      'utf8',
    );
    const cmd = 'git push origin test/hook-verify:master';

    for (const toolName of ['Bash', 'exec_command'] as const) {
      const requests: InteractionRequest[] = [];
      const denyRes = await handleCodexHook(
        {
          hook_event_name: 'PreToolUse',
          session_id: `cx-push-${toolName}`,
          cwd: dir,
          tool_name: toolName,
          tool_input: { command: cmd },
        },
        {
          homeDir: dir,
          configTomlPath,
          guardConfigPath,
          policy: {
            version: 1,
            commandGuards: [],
            codeRules: [],
            deliveryContracts: [],
          },
          dangerousCommandGuardEnabled: false,
          sendBeacon: () => undefined,
          requestInteraction: async (req) => {
            requests.push(req);
            return {
              requestId: req.requestId,
              action: 'deny',
              reason: '测试拒绝推送到 master',
            };
          },
        },
      );

      expect(requests).toHaveLength(1);
      expect(requests[0]?.policyRuleSource).toBe('git_push_release');
      expect(requests[0]?.command).toBe(cmd);
      expect(denyRes.stdoutJson).toEqual({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: '测试拒绝推送到 master',
        },
      });
    }
  });
});
