import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { afterEach, describe, expect, it } from 'vitest';

import type { AgentPulsePolicy } from '@agentpulse/policy';

import { upsertProjectFileHintSync } from '../src/adapters/managed-artifacts/fs-file-hint-store.js';
import { writeExecutableSkillSync } from '../src/adapters/managed-artifacts/fs-executable-skill-store.js';
import {
  AGY_CODE_RULE_PRE_TOOL_MATCHER,
  AGY_FILE_HINT_POST_TOOL_MATCHER,
  HOOK_MATCHER,
  handleAgyPostToolUse,
  handleAgyPreInvocation,
  handleAgyPreToolUse,
  installAgyHook,
  isAgyHookInstalled,
} from '../src/app/agy-hook.js';
import { handleClaudeHook, isClaudeHookInstalled } from '../src/app/claude-hook.js';
import {
  handleCodexHook,
  installCodexHook,
  isCodexHookInstalled,
} from '../src/app/codex-hook.js';
import { handleCopilotHook, isCopilotHookInstalled } from '../src/app/copilot-hook.js';
import { inspectThirdPartyHooksSync } from '../src/app/daemon/hook-health.js';
import { SourceRegistry } from '../src/app/daemon/source-registry.js';
import { LiveDaemon } from '../src/app/live-daemon.js';
import {
  evaluateSkillRuntimePreToolGuard,
  recordSkillRuntimeToolOutcome,
} from '../src/app/skill-runtime-guard.js';
import { SessionEngine } from '../src/domain/index.js';
import type {
  IpcServerHandlers,
  IpcServerMessage,
  IpcServerPort,
  L2DiagnosisRequest,
  LiveFactsBatch,
  LiveIngestionPort,
  SemanticAnnotation,
  SemanticDiagnoserPort,
} from '../src/ports/index.js';

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

async function makeTempDir(prefix = 'vigil-phase1-closure-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn !== undefined) {
      await fn();
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
});

async function setupProjectWithSkill(): Promise<{
  readonly root: string;
  readonly homeDir: string;
  readonly repoDir: string;
  readonly stateDir: string;
  readonly dbPath: string;
  readonly scriptPath: string;
}> {
  const root = await makeTempDir();
  const homeDir = path.join(root, 'home');
  const repoDir = path.join(root, 'repo');
  const stateDir = path.join(root, 'runtime-guards');
  const smartflowDir = path.join(root, 'smartflow');
  const dbPath = path.join(smartflowDir, 'trace.db');

  await mkdir(homeDir, { recursive: true });
  await mkdir(path.join(repoDir, 'macos'), { recursive: true });
  await mkdir(smartflowDir, { recursive: true });

  const written = writeExecutableSkillSync(
    {
      slug: 'macos-build',
      assetId: 'asset-skill-macos-build',
      title: 'macOS 构建与测试',
      description: '构建并运行 macOS Swift 包单测',
      projectName: 'repo',
      projectCwd: repoDir,
      fileScopes: ['macos/**'],
      deliveryGateEnabled: true,
      steps: [
        'swift build --package-path macos',
        'swift test --package-path macos',
      ],
    },
    { homeDir },
  );

  return {
    root,
    homeDir,
    repoDir,
    stateDir,
    dbPath,
    scriptPath: written.scriptPath,
  };
}

function readPolicyHits(dbPath: string): Array<{
  readonly rule_id: string;
  readonly rule_kind: string;
  readonly decision: string;
  readonly agent: string;
}> {
  if (!existsSync(dbPath)) return [];
  const db = new DatabaseSync(dbPath);
  try {
    return db
      .prepare('SELECT rule_id, rule_kind, decision, agent FROM policy_hits ORDER BY timestamp ASC')
      .all() as Array<{
      readonly rule_id: string;
      readonly rule_kind: string;
      readonly decision: string;
      readonly agent: string;
    }>;
  } finally {
    db.close();
  }
}

class FakeIngestion implements LiveIngestionPort {
  async start(_onBatch: (batch: LiveFactsBatch) => void): Promise<void> {}
  async stop(): Promise<void> {}
}

class NoopIpc implements IpcServerPort {
  readonly socketPath = '/tmp/noop-phase1-closure.sock';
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
      createdAt: 1_765_000_000_000,
    };
  }
}

// ============================================================================
// 1. skill-runtime-guard：PreToolUse 不再乐观写入 passedSkillSlugs
// ============================================================================

describe('1. skill-runtime-guard PostToolUse 真实结果验收闭环', () => {
  it('PreToolUse 跑 run.sh 不写 passedSkillSlugs；PostToolUse 失败清除旧通过态，成功后才放行 git commit', async () => {
    const env = await setupProjectWithSkill();

    // 修改受控目录文件
    evaluateSkillRuntimePreToolGuard({
      agent: 'claude-code',
      sessionId: 'sess-closure-1',
      cwd: env.repoDir,
      toolName: 'Edit',
      toolInput: { file_path: 'macos/App.swift' },
      nowMs: 1_000_000,
      homeDir: env.homeDir,
      guardStateDir: env.stateDir,
      policyDbPath: env.dbPath,
    });

    // PreToolUse 执行 scripts/run.sh 不应直接记入 passedSkillSlugs
    const preRunRes = evaluateSkillRuntimePreToolGuard({
      agent: 'claude-code',
      sessionId: 'sess-closure-1',
      cwd: env.repoDir,
      toolName: 'Bash',
      toolInput: { command: `bash ${env.scriptPath}` },
      nowMs: 1_001_000,
      homeDir: env.homeDir,
      guardStateDir: env.stateDir,
      policyDbPath: env.dbPath,
    });
    expect(preRunRes).toEqual({ decision: 'allow' });

    // 未经过 PostToolUse(isError: false) 确认时，git commit 必须仍被拦住
    const commitWithoutPost = evaluateSkillRuntimePreToolGuard({
      agent: 'claude-code',
      sessionId: 'sess-closure-1',
      cwd: env.repoDir,
      toolName: 'Bash',
      toolInput: { command: 'git commit -m "before post"' },
      nowMs: 1_002_000,
      homeDir: env.homeDir,
      guardStateDir: env.stateDir,
      policyDbPath: env.dbPath,
    });
    expect(commitWithoutPost.decision).toBe('confirm');

    // PostToolUse(isError: true) 不得放行
    recordSkillRuntimeToolOutcome({
      sessionId: 'sess-closure-1',
      cwd: env.repoDir,
      toolName: 'Bash',
      toolInput: { command: `bash ${env.scriptPath}` },
      isError: true,
      nowMs: 1_003_000,
      homeDir: env.homeDir,
      guardStateDir: env.stateDir,
    });
    const commitAfterFail = evaluateSkillRuntimePreToolGuard({
      agent: 'claude-code',
      sessionId: 'sess-closure-1',
      cwd: env.repoDir,
      toolName: 'Bash',
      toolInput: { command: 'git commit -m "after fail"' },
      nowMs: 1_004_000,
      homeDir: env.homeDir,
      guardStateDir: env.stateDir,
      policyDbPath: env.dbPath,
    });
    expect(commitAfterFail.decision).toBe('confirm');

    // PostToolUse(isError: false) 后才真正放行 git commit
    recordSkillRuntimeToolOutcome({
      sessionId: 'sess-closure-1',
      cwd: env.repoDir,
      toolName: 'Bash',
      toolInput: { command: `bash ${env.scriptPath}` },
      isError: false,
      nowMs: 1_005_000,
      homeDir: env.homeDir,
      guardStateDir: env.stateDir,
    });
    const commitAfterPass = evaluateSkillRuntimePreToolGuard({
      agent: 'claude-code',
      sessionId: 'sess-closure-1',
      cwd: env.repoDir,
      toolName: 'Bash',
      toolInput: { command: 'git commit -m "after pass"' },
      nowMs: 1_006_000,
      homeDir: env.homeDir,
      guardStateDir: env.stateDir,
      policyDbPath: env.dbPath,
    });
    expect(commitAfterPass).toEqual({ decision: 'allow' });

    // 再次重跑 run.sh 但 PostToolUse(isError: true) -> 必须清除已有的 passedSkillSlugs，防止沿用旧通过态
    recordSkillRuntimeToolOutcome({
      sessionId: 'sess-closure-1',
      cwd: env.repoDir,
      toolName: 'Bash',
      toolInput: { command: `bash ${env.scriptPath}` },
      isError: true,
      nowMs: 1_007_000,
      homeDir: env.homeDir,
      guardStateDir: env.stateDir,
    });
    const commitAfterRegression = evaluateSkillRuntimePreToolGuard({
      agent: 'claude-code',
      sessionId: 'sess-closure-1',
      cwd: env.repoDir,
      toolName: 'Bash',
      toolInput: { command: 'git commit -m "after rerun fail"' },
      nowMs: 1_008_000,
      homeDir: env.homeDir,
      guardStateDir: env.stateDir,
      policyDbPath: env.dbPath,
    });
    expect(commitAfterRegression.decision).toBe('confirm');
  });
});

// ============================================================================
// 2. agy-hook：旧版升级 + 新写文件工具 + pending hint 真实投递 + PostToolUse
// ============================================================================

describe('2. agy-hook 完整升级、待投递审计去假账与 PostToolUse 闭环', () => {
  it('旧版 hooks.json 判为未安装，installAgyHook 平滑升级并保留第三方 context-compact-reminder', async () => {
    const dir = await makeTempDir();
    const hooksJsonPath = path.join(dir, 'hooks.json');
    const thirdParty = {
      enabled: true,
      PreInvocation: [{ type: 'command', command: 'node /tmp/compact.mjs', timeout: 10 }],
    };
    await writeFile(
      hooksJsonPath,
      JSON.stringify(
        {
          'context-compact-reminder': thirdParty,
          'agent-pulse': {
            PreToolUse: [
              {
                matcher: 'ask_question|run_command',
                hooks: [{ type: 'command', command: 'node /old/cli.js hook pre-tool' }],
              },
            ],
          },
        },
        null,
        2,
      ),
      'utf8',
    );

    expect(isAgyHookInstalled({ hooksJsonPath })).toBe(false);

    const upgraded = await installAgyHook({
      hooksJsonPath,
      cliDistPath: '/opt/vigil/dist/app/cli.js',
      nodeExecutable: '/opt/homebrew/bin/node',
    });
    expect(upgraded.installed).toBe(true);
    expect(upgraded.changed).toBe(true);
    expect(isAgyHookInstalled({ hooksJsonPath })).toBe(true);

    const parsed = JSON.parse(await readFile(hooksJsonPath, 'utf8')) as Record<string, unknown>;
    expect(parsed['context-compact-reminder']).toEqual(thirdParty);
    expect(AGY_CODE_RULE_PRE_TOOL_MATCHER).toContain('replace_file_content');
    expect(AGY_CODE_RULE_PRE_TOOL_MATCHER).toContain('write_to_file');
    expect(AGY_FILE_HINT_POST_TOOL_MATCHER).toContain('run_command');
    expect(HOOK_MATCHER).toContain('run_command');
  });

  it('L2 轻推与 amber codeRule 在 PreToolUse 不写假 policy_hits(warn)，而是在 PreInvocation 真实投递时记账', async () => {
    const env = await setupProjectWithSkill();
    const amberPolicy: AgentPulsePolicy = {
      version: 1,
      commandGuards: [],
      deliveryContracts: [],
      codeRules: [
        {
          id: 'java-amber-todo',
          files: ['**/*.java'],
          forbidPattern: '\\bTODO_HACK\\b',
          severity: 'amber',
          reason: '避免提交临时 TODO_HACK 标记',
          fixHint: '请改用正式 Issue 跟踪。',
        },
      ],
    };

    // 1) write_to_file 命中 amber codeRule -> PreToolUse 放行 ask，不写假 warn 审计
    const amberRes = await handleAgyPreToolUse(
      {
        conversationId: 'agy-pending-1',
        workspacePaths: [env.repoDir],
        toolCall: {
          name: 'write_to_file',
          args: {
            TargetFile: path.join(env.repoDir, 'macos', 'Demo.java'),
            CodeContent: 'const tag = "TODO_HACK";',
          },
        },
      },
      {
        policy: amberPolicy,
        homeDir: env.homeDir,
        guardStateDir: env.stateDir,
        policyDbPath: env.dbPath,
      },
    );
    expect(amberRes).toEqual({ decision: 'ask' });
    expect(readPolicyHits(env.dbPath)).toHaveLength(0);

    // 2) 手敲命令触发 L2 轻推 -> PreToolUse 放行 ask，仍不写假 warn 审计
    const nudgeRes = await handleAgyPreToolUse(
      {
        conversationId: 'agy-pending-1',
        workspacePaths: [env.repoDir],
        toolCall: {
          name: 'run_command',
          args: { CommandLine: 'swift build --package-path macos' },
        },
      },
      {
        policy: amberPolicy,
        homeDir: env.homeDir,
        guardStateDir: env.stateDir,
        policyDbPath: env.dbPath,
      },
    );
    expect(nudgeRes).toEqual({ decision: 'ask' });
    expect(readPolicyHits(env.dbPath)).toHaveLength(0);

    // 3) PreInvocation 消费 pending hint 真实注入模型 -> 此时才记入两条 warn 审计
    const preInvRes = handleAgyPreInvocation(
      {
        conversationId: 'agy-pending-1',
        workspacePaths: [env.repoDir],
      },
      {
        homeDir: env.homeDir,
        guardStateDir: env.stateDir,
        policyDbPath: env.dbPath,
      },
    ) as { injectSteps?: Array<{ systemMessage?: { systemMessage?: string } }> };

    const deliveredMsg = preInvRes.injectSteps?.[0]?.systemMessage?.systemMessage ?? '';
    expect(deliveredMsg).toContain('TODO_HACK');
    expect(deliveredMsg).toContain('vigil-macos-build');

    const hitsAfterDeliver = readPolicyHits(env.dbPath);
    expect(hitsAfterDeliver.some((h) => h.rule_kind === 'code_rule' && h.decision === 'warn')).toBe(
      true,
    );
    expect(
      hitsAfterDeliver.some((h) => h.rule_kind === 'skill_runtime' && h.decision === 'warn'),
    ).toBe(true);

    // 二次调用 PreInvocation 无重复投递
    const secondInv = handleAgyPreInvocation(
      { conversationId: 'agy-pending-1', workspacePaths: [env.repoDir] },
      { homeDir: env.homeDir, guardStateDir: env.stateDir, policyDbPath: env.dbPath },
    );
    expect(secondInv).toEqual({});
  });

  it('AGY PostToolUse(run_command) 仅在成功（exitCode=0）后放行 git commit', async () => {
    const env = await setupProjectWithSkill();

    await handleAgyPreToolUse(
      {
        conversationId: 'agy-post-1',
        workspacePaths: [env.repoDir],
        toolCall: {
          name: 'replace_file_content',
          args: {
            TargetFile: path.join(env.repoDir, 'macos', 'Feature.swift'),
            ReplacementContent: 'let ok = true',
          },
        },
      },
      { homeDir: env.homeDir, guardStateDir: env.stateDir, policyDbPath: env.dbPath },
    );

    // PreToolUse 跑 run.sh 后未经过 PostToolUse 成功 -> 仍拦 git commit
    await handleAgyPreToolUse(
      {
        conversationId: 'agy-post-1',
        workspacePaths: [env.repoDir],
        toolCall: { name: 'run_command', args: { CommandLine: `bash ${env.scriptPath}` } },
      },
      { homeDir: env.homeDir, guardStateDir: env.stateDir, policyDbPath: env.dbPath },
    );

    let confirmCount = 0;
    const blockedBeforePost = await handleAgyPreToolUse(
      {
        conversationId: 'agy-post-1',
        workspacePaths: [env.repoDir],
        toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "wip"' } },
      },
      {
        homeDir: env.homeDir,
        guardStateDir: env.stateDir,
        policyDbPath: env.dbPath,
        requestInteraction: async (req) => {
          confirmCount += 1;
          return { requestId: req.requestId, action: 'deny' };
        },
      },
    );
    expect(blockedBeforePost.decision).toBe('deny');
    expect(confirmCount).toBe(1);

    // PostToolUse 失败（exitCode: 1）-> 仍拦
    handleAgyPostToolUse(
      {
        conversationId: 'agy-post-1',
        workspacePaths: [env.repoDir],
        toolCall: { name: 'run_command', args: { CommandLine: `bash ${env.scriptPath}` } },
        toolResult: { exitCode: 1 },
      },
      { homeDir: env.homeDir, guardStateDir: env.stateDir },
    );

    const blockedAfterFail = await handleAgyPreToolUse(
      {
        conversationId: 'agy-post-1',
        workspacePaths: [env.repoDir],
        toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "fail"' } },
      },
      {
        homeDir: env.homeDir,
        guardStateDir: env.stateDir,
        policyDbPath: env.dbPath,
        requestInteraction: async (req) => {
          confirmCount += 1;
          return { requestId: req.requestId, action: 'deny' };
        },
      },
    );
    expect(blockedAfterFail.decision).toBe('deny');
    expect(confirmCount).toBe(2);

    // PostToolUse 成功（exitCode: 0）-> 放行 git commit
    handleAgyPostToolUse(
      {
        conversationId: 'agy-post-1',
        workspacePaths: [env.repoDir],
        toolCall: { name: 'run_command', args: { CommandLine: `bash ${env.scriptPath}` } },
        toolResult: { exitCode: 0 },
      },
      { homeDir: env.homeDir, guardStateDir: env.stateDir },
    );

    const allowedAfterPost = await handleAgyPreToolUse(
      {
        conversationId: 'agy-post-1',
        workspacePaths: [env.repoDir],
        toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "pass"' } },
      },
      {
        homeDir: env.homeDir,
        guardStateDir: env.stateDir,
        policyDbPath: env.dbPath,
        requestInteraction: async () => {
          throw new Error('should not prompt after successful PostToolUse');
        },
      },
    );
    expect(allowedAfterPost).toEqual({ decision: 'ask' });
  });
});

// ============================================================================
// 3. claude-hook & codex-hook：封堵早退旁路 skill-gate + delete_file/mcp + config.toml
// ============================================================================

describe('3. claude-hook & codex-hook 防旁路与 config.toml 检测', () => {
  it('Claude PreToolUse 命中 commandGuards(confirm) 放行后绝不绕过 skill-gate，且支持 delete_file 与 mcp__* 写工具', async () => {
    const env = await setupProjectWithSkill();
    const policy: AgentPulsePolicy = {
      version: 1,
      commandGuards: [
        {
          id: 'confirm-git-commit',
          pattern: '\\bgit\\s+commit\\b',
          action: 'confirm',
          reason: '提交代码前需要人工确认',
        },
      ],
      deliveryContracts: [],
      codeRules: [
        {
          id: 'protect-env',
          files: ['**/.env'],
          protectPath: true,
          severity: 'red',
          reason: '禁止删除或篡改 .env 密钥文件',
        },
        {
          id: 'forbid-eval',
          files: ['**/*.ts'],
          forbidPattern: '\\beval\\s*\\(',
          severity: 'red',
          reason: '禁止使用 eval',
        },
      ],
    };

    // delete_file 命中 protectPath -> deny
    const deleteRes = await handleClaudeHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'cl-1',
        cwd: env.repoDir,
        tool_name: 'delete_file',
        tool_input: { file_path: '.env' },
      },
      { policy, homeDir: env.homeDir, guardStateDir: env.stateDir, sendBeacon: () => undefined },
    );
    expect(deleteRes.stdoutJson).toMatchObject({
      hookSpecificOutput: { permissionDecision: 'deny' },
    });

    // mcp__filesystem__write_file 命中 forbidPattern -> deny
    const mcpWriteRes = await handleClaudeHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'cl-1',
        cwd: env.repoDir,
        tool_name: 'mcp__filesystem__write_file',
        tool_input: { path: 'src/bad.ts', content: 'eval("1+1")' },
      },
      { policy, homeDir: env.homeDir, guardStateDir: env.stateDir, sendBeacon: () => undefined },
    );
    expect(mcpWriteRes.stdoutJson).toMatchObject({
      hookSpecificOutput: { permissionDecision: 'deny' },
    });

    // mcp__filesystem__read_file 不误判为写操作
    const mcpReadRes = await handleClaudeHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'cl-1',
        cwd: env.repoDir,
        tool_name: 'mcp__filesystem__read_file',
        tool_input: { path: '.env' },
      },
      { policy, homeDir: env.homeDir, guardStateDir: env.stateDir, sendBeacon: () => undefined },
    );
    expect(mcpReadRes.stdoutJson).toBeUndefined();

    // 修改 macos/View.swift 触发未验状态
    await handleClaudeHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'cl-1',
        cwd: env.repoDir,
        tool_name: 'Edit',
        tool_input: { file_path: 'macos/View.swift' },
      },
      { policy, homeDir: env.homeDir, guardStateDir: env.stateDir, sendBeacon: () => undefined },
    );

    // git commit 先命中 confirm-git-commit (用户放行)，之后必须继续命中 skill-gate:macos-build
    const seenLabels: string[] = [];
    const commitRes = await handleClaudeHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'cl-1',
        cwd: env.repoDir,
        tool_name: 'Bash',
        tool_input: { command: 'git commit -m "bypass test"' },
      },
      {
        policy,
        homeDir: env.homeDir,
        guardStateDir: env.stateDir,
        policyDbPath: env.dbPath,
        sendBeacon: () => undefined,
        requestInteraction: async (req) => {
          seenLabels.push(req.policyRuleLabel ?? '');
          if (req.policyRuleLabel === 'confirm-git-commit') {
            return { requestId: req.requestId, action: 'allow' };
          }
          return { requestId: req.requestId, action: 'deny', reason: '需先跑验收' };
        },
      },
    );
    expect(seenLabels).toEqual(['confirm-git-commit', 'skill-gate:macos-build']);
    expect(commitRes.stdoutJson).toMatchObject({
      hookSpecificOutput: {
        permissionDecision: 'deny',
        permissionDecisionReason: expect.stringContaining(env.scriptPath),
      },
    });
  });

  it('Codex PreToolUse 命中 confirm 放行后不旁路 skill-gate，且 isCodexHookInstalled 校验 config.toml features.hooks', async () => {
    const env = await setupProjectWithSkill();
    const policy: AgentPulsePolicy = {
      version: 1,
      commandGuards: [
        {
          id: 'confirm-git-commit',
          pattern: '\\bgit\\s+commit\\b',
          action: 'confirm',
          reason: 'Codex 提交确认',
        },
      ],
      deliveryContracts: [],
      codeRules: [],
    };

    await handleCodexHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'cx-1',
        cwd: env.repoDir,
        tool_name: 'write_file',
        tool_input: { file_path: 'macos/Codex.swift', content: 'let a = 1' },
      },
      { policy, homeDir: env.homeDir, guardStateDir: env.stateDir, sendBeacon: () => undefined },
    );

    const seenLabels: string[] = [];
    const commitRes = await handleCodexHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'cx-1',
        cwd: env.repoDir,
        tool_name: 'exec_command',
        tool_input: { cmd: 'git commit -m "codex test"' },
      },
      {
        policy,
        homeDir: env.homeDir,
        guardStateDir: env.stateDir,
        policyDbPath: env.dbPath,
        sendBeacon: () => undefined,
        requestInteraction: async (req) => {
          seenLabels.push(req.policyRuleLabel ?? '');
          if (req.policyRuleLabel === 'confirm-git-commit') {
            return { requestId: req.requestId, action: 'allow' };
          }
          return { requestId: req.requestId, action: 'deny' };
        },
      },
    );
    expect(seenLabels).toEqual(['confirm-git-commit', 'skill-gate:macos-build']);
    expect(commitRes.stdoutJson).toMatchObject({
      hookSpecificOutput: {
        permissionDecision: 'deny',
        permissionDecisionReason: expect.stringContaining(env.scriptPath),
      },
    });

    // isCodexHookInstalled 对 config.toml features.hooks 校验
    const codexDir = path.join(env.root, 'codex-home');
    const hooksPath = path.join(codexDir, 'hooks.json');
    const configTomlPath = path.join(codexDir, 'config.toml');
    await mkdir(codexDir, { recursive: true });
    await installCodexHook({
      hooksPath,
      configTomlPath,
      cliDistPath: '/opt/vigil/dist/app/cli.js',
    });
    expect(isCodexHookInstalled({ hooksPath })).toBe(true);

    // 当 config.toml 存在但未开启 hooks = true 时，isCodexHookInstalled 必须返回 false
    await writeFile(configTomlPath, '[features]\nhooks = false\n', 'utf8');
    expect(isCodexHookInstalled({ hooksPath })).toBe(false);
    expect(isCodexHookInstalled({ hooksPath, configTomlPath })).toBe(false);

    await writeFile(configTomlPath, 'model = "gpt-5"\n', 'utf8');
    expect(isCodexHookInstalled({ hooksPath })).toBe(false);
  });
});

// ============================================================================
// 4. copilot-hook：封堵 confirm/skill-gate 假放行 + view + apply_edits
// ============================================================================

describe('4. copilot-hook 阻断假放行并补齐 view 与 apply_edits', () => {
  it('confirm 与 skill-gate 均返回 deny；view 触发 file-hints；apply_edits 触发 codeRules', async () => {
    const env = await setupProjectWithSkill();
    upsertProjectFileHintSync(
      env.repoDir,
      {
        id: 'hint-swift-concurrency',
        assetId: 'asset-hint-swift',
        title: 'MainActor 约束',
        category: 'engineering_redline',
        files: ['macos/**'],
        reminder: '修改 macos 源码前注意保持 @MainActor 隔离。',
        enabled: true,
        createdAt: 1000,
        updatedAt: 2000,
      },
      { homeDir: env.homeDir },
    );

    const policy: AgentPulsePolicy = {
      version: 1,
      commandGuards: [
        {
          id: 'confirm-danger',
          pattern: '\\brm\\s+-rf\\b',
          action: 'confirm',
          reason: '危险删除操作',
        },
      ],
      deliveryContracts: [],
      codeRules: [
        {
          id: 'forbid-print',
          files: ['**/*.swift'],
          forbidPattern: '\\bprint\\s*\\(',
          severity: 'red',
          reason: '禁止使用裸 print()',
        },
      ],
    };

    // view 工具触发 file-hints
    const viewRes = await handleCopilotHook(
      {
        sessionId: 'cp-1',
        cwd: env.repoDir,
        toolName: 'view',
        toolArgs: { path: 'macos/App.swift' },
      },
      {
        eventName: 'preToolUse',
        policy,
        homeDir: env.homeDir,
        guardStateDir: env.stateDir,
        policyDbPath: env.dbPath,
        sendBeacon: () => undefined,
      },
    );
    expect(viewRes.stdoutJson).toMatchObject({
      permissionDecision: 'allow',
      additionalContext: expect.stringContaining('@MainActor'),
    });

    // 纯 apply_edits 命中 codeRules red -> deny
    const applyEditsRes = await handleCopilotHook(
      {
        sessionId: 'cp-1',
        cwd: env.repoDir,
        toolName: 'apply_edits',
        toolArgs: {
          edits: [
            {
              path: 'macos/App.swift',
              hunks: [{ target: 'let a = 1', replacement: 'print("debug")' }],
            },
          ],
        },
      },
      {
        eventName: 'preToolUse',
        policy,
        homeDir: env.homeDir,
        guardStateDir: env.stateDir,
        policyDbPath: env.dbPath,
        sendBeacon: () => undefined,
      },
    );
    expect(applyEditsRes.stdoutJson).toMatchObject({
      permissionDecision: 'deny',
      permissionDecisionReason: expect.stringContaining('禁止使用裸 print()'),
    });

    // commandGuards(confirm) 不再假放行而是返回 deny
    const confirmDenyRes = await handleCopilotHook(
      {
        sessionId: 'cp-1',
        cwd: env.repoDir,
        toolName: 'bash',
        toolArgs: { command: 'rm -rf dist' },
      },
      {
        eventName: 'preToolUse',
        policy,
        homeDir: env.homeDir,
        guardStateDir: env.stateDir,
        policyDbPath: env.dbPath,
        sendBeacon: () => undefined,
      },
    );
    expect(confirmDenyRes.stdoutJson).toMatchObject({
      permissionDecision: 'deny',
    });

    // 正常 edit 触发修改账本，随后 git commit 命中 skill-gate -> 必须 deny（非 allow！）
    await handleCopilotHook(
      {
        sessionId: 'cp-1',
        cwd: env.repoDir,
        toolName: 'edit',
        toolArgs: { path: 'macos/Clean.swift', new_string: 'let x = 1' },
      },
      {
        eventName: 'preToolUse',
        policy,
        homeDir: env.homeDir,
        guardStateDir: env.stateDir,
        policyDbPath: env.dbPath,
        sendBeacon: () => undefined,
      },
    );

    const skillGateRes = await handleCopilotHook(
      {
        sessionId: 'cp-1',
        cwd: env.repoDir,
        toolName: 'bash',
        toolArgs: { command: 'git commit -m "cp test"' },
      },
      {
        eventName: 'preToolUse',
        policy,
        homeDir: env.homeDir,
        guardStateDir: env.stateDir,
        policyDbPath: env.dbPath,
        sendBeacon: () => undefined,
      },
    );
    expect(skillGateRes.stdoutJson).toMatchObject({
      permissionDecision: 'deny',
      permissionDecisionReason: expect.stringContaining(env.scriptPath),
    });

    // postToolUse 跑通脚本后才 allow
    await handleCopilotHook(
      {
        sessionId: 'cp-1',
        cwd: env.repoDir,
        toolName: 'bash',
        toolArgs: { command: `bash ${env.scriptPath}` },
        toolResult: { resultType: 'success' },
      },
      {
        eventName: 'postToolUse',
        homeDir: env.homeDir,
        guardStateDir: env.stateDir,
        sendBeacon: () => undefined,
      },
    );

    const allowedCommit = await handleCopilotHook(
      {
        sessionId: 'cp-1',
        cwd: env.repoDir,
        toolName: 'bash',
        toolArgs: { command: 'git commit -m "cp ok"' },
      },
      {
        eventName: 'preToolUse',
        policy,
        homeDir: env.homeDir,
        guardStateDir: env.stateDir,
        policyDbPath: env.dbPath,
        sendBeacon: () => undefined,
      },
    );
    expect(allowedCommit.stdoutJson).toEqual({ permissionDecision: 'allow' });
  });
});

// ============================================================================
// 5. hook-health & source-registry：Copilot bash+*.json 巡检 + 全宿主自动平滑升级
// ============================================================================

describe('5. hook-health 巡检补盲与 source-registry 全宿主自动平滑升级', () => {
  it('hook-health 兼容 Copilot bash 字段并扫描 ~/.copilot/hooks/*.json 兄弟文件', async () => {
    const root = await makeTempDir();
    const hooksDir = path.join(root, '.copilot', 'hooks');
    await mkdir(hooksDir, { recursive: true });

    // 即使 vigil.json 不存在，兄弟文件 codeisland.json 中的失效 bash 命令也必须检出
    const codeislandPath = path.join(hooksDir, 'codeisland.json');
    const missingBin = path.join(root, 'missing', 'codeisland-bridge');
    await writeFile(
      codeislandPath,
      JSON.stringify(
        {
          version: 1,
          hooks: {
            preToolUse: [
              {
                type: 'command',
                bash: `${missingBin} --event preToolUse`,
              },
            ],
          },
        },
        null,
        2,
      ),
      'utf8',
    );

    const issues = inspectThirdPartyHooksSync({
      sourceId: 'copilot',
      configPath: path.join(hooksDir, 'vigil.json'),
      displayConfigPath: '~/.copilot/hooks/vigil.json',
      homeDir: root,
    });

    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      kind: 'broken_binary',
      missingPath: missingBin,
      configPath: '~/.copilot/hooks/codeisland.json',
      events: ['preToolUse'],
    });
  });

  it('SourceRegistry.verifyAndRepairHooks 自动平滑升级 AGY/Claude/Codex/Copilot 等旧版 Hook 并保留第三方配置', async () => {
    const home = await makeTempDir();
    const agyHooksPath = path.join(home, '.gemini', 'config', 'hooks.json');
    const claudeSettingsPath = path.join(home, '.claude', 'settings.json');
    const codexHooksPath = path.join(home, '.codex', 'hooks.json');
    const codexConfigPath = path.join(home, '.codex', 'config.toml');
    const copilotHookPath = path.join(home, '.copilot', 'hooks', 'vigil.json');

    await mkdir(path.dirname(agyHooksPath), { recursive: true });
    await mkdir(path.dirname(claudeSettingsPath), { recursive: true });
    await mkdir(path.dirname(codexHooksPath), { recursive: true });
    await mkdir(path.dirname(copilotHookPath), { recursive: true });

    // AGY 旧版 hooks.json（仅 PreToolUse，且含第三方 context-compact-reminder）
    await writeFile(
      agyHooksPath,
      JSON.stringify({
        'context-compact-reminder': { enabled: true },
        'agent-pulse': {
          PreToolUse: [
            {
              matcher: 'ask_question|run_command',
              hooks: [{ type: 'command', command: 'node /old/cli.js hook pre-tool' }],
            },
          ],
        },
      }),
      'utf8',
    );

    // Claude 旧版 settings.json（仅 Stop，缺 PreToolUse / PostToolUse / SessionStart，且含第三方 lint）
    await writeFile(
      claudeSettingsPath,
      JSON.stringify({
        hooks: {
          PreToolUse: [{ matcher: 'Edit', hooks: [{ type: 'command', command: 'echo third-party' }] }],
          Stop: [{ hooks: [{ type: 'command', command: 'node /old/cli.js hook claude' }] }],
        },
      }),
      'utf8',
    );

    // Codex hooks.json 已安装但 config.toml 缺少 features.hooks = true
    await installCodexHook({
      hooksPath: codexHooksPath,
      configTomlPath: codexConfigPath,
      cliDistPath: '/opt/vigil/dist/app/cli.js',
    });
    await writeFile(codexConfigPath, 'model = "gpt-5"\n', 'utf8');

    // Copilot 旧版 vigil.json 缺 preToolUse/postToolUse
    await writeFile(
      copilotHookPath,
      JSON.stringify({
        version: 1,
        hooks: {
          sessionStart: [{ type: 'command', bash: 'node /old/cli.js copilot-hook --event sessionStart' }],
        },
      }),
      'utf8',
    );

    // WorkBuddy / DSH 未曾安装，不应被强行写入
    const workBuddySettingsPath = path.join(home, '.workbuddy', 'settings.json');
    const dshHooksPath = path.join(home, '.dsh', 'hooks.json');

    const registry = new SourceRegistry({
      tailers: {},
      homeDir: home,
      stateDir: path.join(home, '.agentpulse'),
      agyHooksJsonPath: agyHooksPath,
      claudeSettingsPath,
      codexHooksPath,
      copilotHookPath,
      workBuddySettingsPath,
      dshHooksPath,
      cliDistPath: '/opt/vigil/dist/app/cli.js',
    });

    expect(isAgyHookInstalled({ hooksJsonPath: agyHooksPath })).toBe(false);
    expect(isCodexHookInstalled({ hooksPath: codexHooksPath })).toBe(false);

    const result = await registry.verifyAndRepairHooks();
    expect(result.repairedSources).toEqual(
      expect.arrayContaining(['antigravity', 'claude-code', 'codex', 'copilot']),
    );
    expect(result.repairedSources).not.toContain('workbuddy');
    expect(result.repairedSources).not.toContain('dsh');

    expect(isAgyHookInstalled({ hooksJsonPath: agyHooksPath })).toBe(true);
    expect(isClaudeHookInstalled({ settingsPath: claudeSettingsPath })).toBe(true);
    expect(isCodexHookInstalled({ hooksPath: codexHooksPath })).toBe(true);
    expect(isCopilotHookInstalled({ hookPath: copilotHookPath })).toBe(true);

    // 第三方配置完好保留
    const agyAfter = JSON.parse(await readFile(agyHooksPath, 'utf8')) as Record<string, unknown>;
    expect(agyAfter['context-compact-reminder']).toEqual({ enabled: true });

    const claudeAfter = JSON.parse(await readFile(claudeSettingsPath, 'utf8')) as {
      hooks: { PreToolUse: Array<{ hooks: Array<{ command: string }> }> };
    };
    expect(
      claudeAfter.hooks.PreToolUse.some((g) => g.hooks.some((h) => h.command === 'echo third-party')),
    ).toBe(true);
    expect(existsSync(workBuddySettingsPath)).toBe(false);
    expect(existsSync(dshHooksPath)).toBe(false);
  });
});

// ============================================================================
// 6. live-daemon Gate 1.5：消除 Claude/WorkBuddy/Codex 双重偷耗 file-hint
// ============================================================================

describe('6. live-daemon Gate 1.5 宿主过滤', () => {
  it('Claude/WorkBuddy/Codex/AGY/Copilot 不触发 Daemon Gate 1.5 偷耗配额，仅 Pi 消费并返回 file_hint', async () => {
    const root = await makeTempDir();
    const homeDir = path.join(root, 'home');
    const repoDir = path.join(root, 'repo');
    const stateDir = path.join(root, 'guard-state');
    const dbPath = path.join(root, 'smartflow', 'trace.db');
    await mkdir(homeDir, { recursive: true });
    await mkdir(path.join(repoDir, 'src'), { recursive: true });
    await mkdir(path.dirname(dbPath), { recursive: true });
    await writeFile(path.join(repoDir, 'src', 'pay.ts'), 'export const pay = 1;\n', 'utf8');

    upsertProjectFileHintSync(
      repoDir,
      {
        id: 'rule-pay-idempotent',
        assetId: 'asset-pay',
        title: '幂等保护',
        category: 'engineering_redline',
        files: ['src/pay.ts'],
        reminder: '支付变更必须携带 idempotencyKey。',
        enabled: true,
        createdAt: 1000,
        updatedAt: 2000,
      },
      { homeDir },
    );

    let clock = 1_765_000_000_000;
    const daemon = new LiveDaemon({
      ingestion: new FakeIngestion(),
      ipc: new NoopIpc(),
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      homeDir,
      guardStateDir: stateDir,
      policyDbPath: dbPath,
      runtimeGuardrailHintsEnabled: true,
      now: () => clock,
    } as ConstructorParameters<typeof LiveDaemon>[0] & {
      guardStateDir?: string;
      policyDbPath?: string;
    });
    await daemon.start();
    cleanups.push(() => daemon.stop());

    // Claude / WorkBuddy / Codex / AGY / Copilot 的 tool_start 绝不消费 file_hint 配额
    for (const [idx, agentType] of [
      'claude-code',
      'workbuddy',
      'codex',
      'antigravity',
      'copilot',
    ].entries()) {
      clock += 1000;
      const hint = daemon.handleBeacon({
        kind: 'tool_start',
        agentType,
        sessionId: `sess-${agentType}-${idx}`,
        cwd: repoDir,
        ts: clock,
        toolName: 'read_file',
        targetPath: 'src/pay.ts',
      });
      expect(hint).toBeUndefined();
    }

    // 确认 Claude 本地 PreToolUse 仍能完整拿到该会话的 file_hint（未被 Daemon 偷耗）
    const claudeLocalRes = await handleClaudeHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'sess-claude-code-0',
        cwd: repoDir,
        tool_name: 'Read',
        tool_input: { file_path: 'src/pay.ts' },
      },
      { homeDir, guardStateDir: stateDir, policyDbPath: dbPath, sendBeacon: () => undefined },
    );
    expect(claudeLocalRes.stdoutJson).toMatchObject({
      hookSpecificOutput: {
        additionalContext: expect.stringContaining('idempotencyKey'),
      },
    });

    // Pi 的 tool_start 正常通过 Daemon Gate 1.5 返回 file_hint
    clock += 1000;
    const piHint = daemon.handleBeacon({
      kind: 'tool_start',
      agentType: 'pi',
      sessionId: 'sess-pi-1',
      cwd: repoDir,
      ts: clock,
      toolName: 'read',
      targetPath: 'src/pay.ts',
    });
    expect(piHint?.kind).toBe('file_hint');
    expect(piHint?.message).toContain('idempotencyKey');
  });
});
