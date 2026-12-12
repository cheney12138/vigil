import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { afterEach, describe, expect, it } from 'vitest';

import type { AgentPulsePolicy } from '@agentpulse/policy';

import { writeExecutableSkillSync } from '../src/adapters/managed-artifacts/fs-executable-skill-store.js';
import { upsertProjectFileHintSync } from '../src/adapters/managed-artifacts/fs-file-hint-store.js';
import {
  handleAgyPostToolUse,
  handleAgyPreInvocation,
  handleAgyPreToolUse,
} from '../src/app/agy-hook.js';
import { handleClaudeHook } from '../src/app/claude-hook.js';
import { handleCodexHook } from '../src/app/codex-hook.js';
import { handleCopilotHook } from '../src/app/copilot-hook.js';
import { consumeStagedFileHints } from '../src/app/file-hint-runtime-guard.js';
import {
  resolveUnifiedHookContext,
  runUnifiedPostToolPipeline,
  runUnifiedPreToolPipeline,
} from '../src/app/hooks/unified-hook-pipeline.js';
import { readSkillRuntimeMutatedPaths } from '../src/app/skill-runtime-guard.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix = 'vigil-phase3-pipeline-'): Promise<string> {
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

interface TestRepoEnv {
  readonly root: string;
  readonly homeDir: string;
  readonly repoDir: string;
  readonly nestedDir: string;
  readonly stateDir: string;
  readonly dbPath: string;
  readonly scriptPath: string;
}

async function setupGitRepoWithSkillAndHints(): Promise<TestRepoEnv> {
  const root = await makeTempDir();
  const homeDir = path.join(root, 'home');
  const repoDirRaw = path.join(root, 'my-git-repo');
  const nestedDirRaw = path.join(repoDirRaw, 'macos', 'Sources');
  const stateDir = path.join(root, 'guard-state');
  const dbPath = path.join(root, 'smartflow', 'trace.db');

  await mkdir(homeDir, { recursive: true });
  await mkdir(path.join(repoDirRaw, '.git'), { recursive: true });
  await mkdir(nestedDirRaw, { recursive: true });
  await mkdir(path.join(repoDirRaw, 'src'), { recursive: true });
  await mkdir(path.dirname(dbPath), { recursive: true });

  const repoDir = await realpath(repoDirRaw);
  const nestedDir = await realpath(nestedDirRaw);

  await writeFile(path.join(nestedDir, 'App.swift'), 'public struct App {}\n', 'utf8');
  await writeFile(path.join(repoDir, 'src', 'service.ts'), 'export const s = 1;\n', 'utf8');

  const written = writeExecutableSkillSync(
    {
      slug: 'macos-build',
      assetId: 'asset-skill-macos',
      title: 'macOS 构建与测试',
      description: '构建并运行 macOS 单测',
      projectName: 'my-git-repo',
      projectCwd: repoDir,
      fileScopes: ['macos/**'],
      deliveryGateEnabled: true,
      steps: ['swift build --package-path macos', 'swift test --package-path macos'],
    },
    { homeDir },
  );

  upsertProjectFileHintSync(
    repoDir,
    {
      id: 'hint-macos-actor',
      assetId: 'asset-hint-macos',
      title: 'MainActor 线程安全',
      category: 'engineering_redline',
      files: ['macos/**'],
      reminder: '修改 macos 模块必须确保 UI 状态更新在 MainActor 上执行。',
      enabled: true,
      createdAt: 1000,
      updatedAt: 2000,
    },
    { homeDir },
  );

  return {
    root,
    homeDir,
    repoDir,
    nestedDir,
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
  readonly project_key: string | null;
}> {
  if (!existsSync(dbPath)) return [];
  const db = new DatabaseSync(dbPath);
  try {
    return db
      .prepare(
        'SELECT rule_id, rule_kind, decision, agent, project_key FROM policy_hits ORDER BY timestamp ASC',
      )
      .all() as Array<{
      readonly rule_id: string;
      readonly rule_kind: string;
      readonly decision: string;
      readonly agent: string;
      readonly project_key: string | null;
    }>;
  } finally {
    db.close();
  }
}

describe('Phase 3 Unified Hook Pipeline', () => {
  const sharedPolicy: AgentPulsePolicy = {
    version: 1,
    commandGuards: [
      {
        id: 'deny-force-push',
        pattern: '\\bgit\\s+push\\b.*--force',
        action: 'deny',
        reason: '禁止强制推送远端分支',
      },
      {
        id: 'confirm-git-commit',
        pattern: '\\bgit\\s+commit\\b',
        action: 'confirm',
        reason: '提交前需人类确认',
      },
    ],
    deliveryContracts: [],
    codeRules: [
      {
        id: 'protect-env',
        files: ['**/.env', '**/.env.*'],
        protectPath: true,
        severity: 'red',
        reason: '禁止写入敏感环境文件',
        fixHint: '请改用 .env.example。',
      },
      {
        id: 'forbid-eval',
        files: ['**/*.ts'],
        forbidPattern: '\\beval\\s*\\(',
        severity: 'red',
        reason: '禁止动态执行 eval',
      },
      {
        id: 'warn-todo',
        files: ['macos/**'],
        forbidPattern: '\\bTODO_TEMP\\b',
        severity: 'amber',
        reason: '避免遗留 TODO_TEMP 标记',
        fixHint: '请改用正式任务号追踪。',
      },
    ],
  };

  it('1. resolveUnifiedHookContext 与 runUnifiedPreToolPipeline：嵌套子目录自动对齐 Git Root 且 4 阶段顺序执行不早退旁路', async () => {
    const env = await setupGitRepoWithSkillAndHints();

    // 1) 嵌套子目录 cwd 自动对齐 Git Root 与 projectKey
    const resolved = resolveUnifiedHookContext({
      agent: 'claude-code',
      cwd: env.nestedDir,
      sessionId: 'sess-unified-1',
      toolName: 'Edit',
      toolInput: { file_path: 'App.swift' },
    });
    expect(resolved.rawCwd).toBe(env.nestedDir);
    expect(resolved.canonicalProjectRoot).toBe(env.repoDir);
    expect(resolved.projectKey).toBe('my-git-repo');

    // 2) Stage 1 codeRules red 立即阻断，且不写入 skill-runtime mutatedPaths
    const redBlocked = runUnifiedPreToolPipeline({
      agent: 'claude-code',
      cwd: env.nestedDir,
      sessionId: 'sess-unified-1',
      toolName: 'Write',
      toolInput: { file_path: '../../.env.prod', content: 'SECRET=1' },
      policy: sharedPolicy,
      homeDir: env.homeDir,
      guardStateDir: env.stateDir,
      dbPath: env.dbPath,
      nowMs: 1_000_000,
    });
    expect(redBlocked.decision).toBe('deny');
    expect(redBlocked.denySource).toBe('code_rule');
    expect(redBlocked.denyRuleId).toBe('protect-env');
    expect(redBlocked.blockReason).toContain('禁止写入敏感环境文件');
    expect(
      readSkillRuntimeMutatedPaths({
        sessionId: 'sess-unified-1',
        cwd: env.repoDir,
        homeDir: env.homeDir,
        guardStateDir: env.stateDir,
        nowMs: 1_000_000,
      }),
    ).toEqual([]);

    // 3) Stage 1 codeRules amber (warn) 不早退：同时触发 Stage 2 file-hints 与 Stage 4 skill-runtime 变更登记
    const amberWithHints = runUnifiedPreToolPipeline({
      agent: 'claude-code',
      cwd: env.nestedDir,
      sessionId: 'sess-unified-1',
      toolName: 'Edit',
      toolInput: { file_path: 'App.swift', new_string: 'let marker = "TODO_TEMP"\npublic struct App {}' },
      policy: sharedPolicy,
      homeDir: env.homeDir,
      guardStateDir: env.stateDir,
      dbPath: env.dbPath,
      nowMs: 1_001_000,
    });
    expect(amberWithHints.decision).toBe('allow');
    expect(amberWithHints.stage1CodeRules.decision).toBe('warn');
    expect(amberWithHints.stage2FileHints.matched).toBe(true);
    expect(amberWithHints.additionalContexts).toHaveLength(2);
    expect(amberWithHints.mergedAdditionalContext).toContain('TODO_TEMP');
    expect(amberWithHints.mergedAdditionalContext).toContain('MainActor');
    expect(
      readSkillRuntimeMutatedPaths({
        sessionId: 'sess-unified-1',
        cwd: env.repoDir,
        homeDir: env.homeDir,
        guardStateDir: env.stateDir,
        nowMs: 1_001_000,
      }),
    ).toEqual(['macos/Sources/App.swift']);

    // 4) 从不同子目录（repoDir/src）执行 git commit：Stage 3 confirm 绝不早退跳过 Stage 4 skill-gate
    const commitPipeline = runUnifiedPreToolPipeline({
      agent: 'claude-code',
      cwd: path.join(env.repoDir, 'src'),
      sessionId: 'sess-unified-1',
      toolName: 'Bash',
      toolInput: { command: 'git commit -m "nested change"' },
      command: 'git commit -m "nested change"',
      policy: sharedPolicy,
      homeDir: env.homeDir,
      guardStateDir: env.stateDir,
      dbPath: env.dbPath,
      nowMs: 1_002_000,
    });
    expect(commitPipeline.decision).toBe('confirm');
    expect(commitPipeline.stage3CommandGuards.decision).toBe('confirm');
    expect(commitPipeline.stage3CommandGuards.ruleId).toBe('confirm-git-commit');
    expect(commitPipeline.stage4SkillRuntime.decision).toBe('confirm');
    expect(commitPipeline.stage4SkillRuntime.ruleId).toBe('skill-gate:macos-build');
    expect(commitPipeline.pendingConfirmations.map((c) => `${c.kind}:${c.ruleId}`)).toEqual([
      'command_guard:confirm-git-commit',
      'skill_gate:skill-gate:macos-build',
    ]);

    // 5) Stage 3 deny（git push --force）立即阻断
    const denyCmd = runUnifiedPreToolPipeline({
      agent: 'claude-code',
      cwd: env.nestedDir,
      sessionId: 'sess-unified-1',
      toolName: 'Bash',
      toolInput: { command: 'git push --force origin main' },
      command: 'git push --force origin main',
      policy: sharedPolicy,
      homeDir: env.homeDir,
      guardStateDir: env.stateDir,
      dbPath: env.dbPath,
      nowMs: 1_003_000,
    });
    expect(denyCmd.decision).toBe('deny');
    expect(denyCmd.denySource).toBe('command_guard');
    expect(denyCmd.denyRuleId).toBe('deny-force-push');
    const hits = readPolicyHits(env.dbPath);
    expect(hits.some((h) => h.rule_id === 'deny-force-push' && h.project_key === 'my-git-repo')).toBe(
      true,
    );
  });

  it('2. runUnifiedPostToolPipeline：run.sh 仅 !isError 标记通过，isError 清除通过态，文件变更失效重拦，stage 模式暂存 file-hints', async () => {
    const env = await setupGitRepoWithSkillAndHints();
    const emptyPolicy: AgentPulsePolicy = {
      version: 1,
      commandGuards: [],
      codeRules: [],
      deliveryContracts: [],
    };

    // PostToolUse(read_file) with fileHintsMode='stage' -> 暂存并可被 consumeStagedFileHints 消费
    const postRead = runUnifiedPostToolPipeline(
      {
        agent: 'antigravity',
        cwd: env.nestedDir,
        sessionId: 'sess-post-1',
        toolName: 'read_file',
        toolInput: { Path: path.join(env.nestedDir, 'App.swift') },
        isError: false,
        homeDir: env.homeDir,
        guardStateDir: env.stateDir,
        dbPath: env.dbPath,
        nowMs: 2_000_000,
      },
      { fileHintsMode: 'stage' },
    );
    expect(postRead.stagedFileHintCount).toBe(1);
    const consumed = consumeStagedFileHints({
      agent: 'antigravity',
      sessionId: 'sess-post-1',
      cwd: env.repoDir,
      homeDir: env.homeDir,
      guardStateDir: env.stateDir,
      policyDbPath: env.dbPath,
      nowMs: 2_000_500,
    });
    expect(consumed.hasHints).toBe(true);
    expect(consumed.systemMessage).toContain('MainActor');

    // PostToolUse(edit_file) 在受控目录修改文件 -> 自动登记变更
    const postEdit = runUnifiedPostToolPipeline({
      agent: 'claude-code',
      cwd: env.nestedDir,
      sessionId: 'sess-post-1',
      toolName: 'edit_file',
      toolInput: { file_path: 'App.swift' },
      isError: false,
      homeDir: env.homeDir,
      guardStateDir: env.stateDir,
      nowMs: 2_001_000,
    });
    expect(postEdit.fileMutationRecorded).toBe(true);
    expect(postEdit.mutatedFilePaths).toEqual(['macos/Sources/App.swift']);

    // PostToolUse(run.sh, isError: true) -> 不得放行 git commit
    runUnifiedPostToolPipeline({
      agent: 'claude-code',
      cwd: env.nestedDir,
      sessionId: 'sess-post-1',
      toolName: 'Bash',
      toolInput: { command: `bash ${env.scriptPath}` },
      command: `bash ${env.scriptPath}`,
      isError: true,
      homeDir: env.homeDir,
      guardStateDir: env.stateDir,
      nowMs: 2_002_000,
    });
    const afterFail = runUnifiedPreToolPipeline({
      agent: 'claude-code',
      cwd: env.repoDir,
      sessionId: 'sess-post-1',
      toolName: 'Bash',
      toolInput: { command: 'git commit -m "fail"' },
      command: 'git commit -m "fail"',
      policy: emptyPolicy,
      homeDir: env.homeDir,
      guardStateDir: env.stateDir,
      dbPath: env.dbPath,
      nowMs: 2_002_500,
    });
    expect(afterFail.stage4SkillRuntime.decision).toBe('confirm');

    // PostToolUse(run.sh, isError: false) -> 放行 git commit
    runUnifiedPostToolPipeline({
      agent: 'claude-code',
      cwd: env.nestedDir,
      sessionId: 'sess-post-1',
      toolName: 'Bash',
      toolInput: { command: `bash ${env.scriptPath}` },
      command: `bash ${env.scriptPath}`,
      isError: false,
      homeDir: env.homeDir,
      guardStateDir: env.stateDir,
      nowMs: 2_003_000,
    });
    const afterPass = runUnifiedPreToolPipeline({
      agent: 'claude-code',
      cwd: env.repoDir,
      sessionId: 'sess-post-1',
      toolName: 'Bash',
      toolInput: { command: 'git commit -m "pass"' },
      command: 'git commit -m "pass"',
      policy: emptyPolicy,
      homeDir: env.homeDir,
      guardStateDir: env.stateDir,
      dbPath: env.dbPath,
      nowMs: 2_003_500,
    });
    expect(afterPass.decision).toBe('allow');
    expect(afterPass.stage4SkillRuntime.decision).toBe('allow');

    // 再次修改文件 -> 失效通过态，重新拦截 git commit
    runUnifiedPostToolPipeline({
      agent: 'claude-code',
      cwd: env.repoDir,
      sessionId: 'sess-post-1',
      toolName: 'write_file',
      toolInput: { file_path: 'macos/Sources/NewFile.swift', content: 'let x = 1' },
      isError: false,
      homeDir: env.homeDir,
      guardStateDir: env.stateDir,
      nowMs: 2_004_000,
    });
    const reBlocked = runUnifiedPreToolPipeline({
      agent: 'claude-code',
      cwd: env.repoDir,
      sessionId: 'sess-post-1',
      toolName: 'Bash',
      toolInput: { command: 'git commit -m "after mutation"' },
      command: 'git commit -m "after mutation"',
      policy: emptyPolicy,
      homeDir: env.homeDir,
      guardStateDir: env.stateDir,
      dbPath: env.dbPath,
      nowMs: 2_004_500,
    });
    expect(reBlocked.decision).toBe('confirm');
    expect(reBlocked.stage4SkillRuntime.decision).toBe('confirm');

    // 跑通后若再次失败 (isError: true) -> 清除旧通过态
    runUnifiedPostToolPipeline({
      agent: 'claude-code',
      cwd: env.repoDir,
      sessionId: 'sess-post-1',
      toolName: 'Bash',
      toolInput: { command: `bash ${env.scriptPath}` },
      command: `bash ${env.scriptPath}`,
      isError: false,
      homeDir: env.homeDir,
      guardStateDir: env.stateDir,
      nowMs: 2_005_000,
    });
    runUnifiedPostToolPipeline({
      agent: 'claude-code',
      cwd: env.repoDir,
      sessionId: 'sess-post-1',
      toolName: 'Bash',
      toolInput: { command: `bash ${env.scriptPath}` },
      command: `bash ${env.scriptPath}`,
      isError: true,
      homeDir: env.homeDir,
      guardStateDir: env.stateDir,
      nowMs: 2_006_000,
    });
    const invalidatedByError = runUnifiedPreToolPipeline({
      agent: 'claude-code',
      cwd: env.repoDir,
      sessionId: 'sess-post-1',
      toolName: 'Bash',
      toolInput: { command: 'git commit -m "after failed rerun"' },
      command: 'git commit -m "after failed rerun"',
      policy: emptyPolicy,
      homeDir: env.homeDir,
      guardStateDir: env.stateDir,
      dbPath: env.dbPath,
      nowMs: 2_006_500,
    });
    expect(invalidatedByError.stage4SkillRuntime.decision).toBe('confirm');
  });

  it('3. 四大宿主（AGY / Claude / Codex / Copilot）在相同规则下经由共享管线输出各自正确协议格式', async () => {
    const env = await setupGitRepoWithSkillAndHints();

    // --- 3A. Antigravity ---
    const agyRed = await handleAgyPreToolUse(
      {
        conversationId: 'p3-agy',
        workspacePaths: [env.repoDir],
        toolCall: {
          name: 'write_to_file',
          args: { TargetFile: path.join(env.repoDir, 'src', 'bad.ts'), CodeContent: 'eval("1")' },
        },
      },
      { policy: sharedPolicy, homeDir: env.homeDir, guardStateDir: env.stateDir, policyDbPath: env.dbPath },
    );
    expect(agyRed.decision).toBe('deny');

    // AGY 修改受控目录 + amber 警告 -> ask 且暂存 pendingHint（PreInvocation 才真实投递）
    const agyWarn = await handleAgyPreToolUse(
      {
        conversationId: 'p3-agy',
        workspacePaths: [env.repoDir],
        toolCall: {
          name: 'replace_file_content',
          args: { TargetFile: path.join(env.nestedDir, 'App.swift'), ReplacementContent: 'let marker = "TODO_TEMP"' },
        },
      },
      { policy: sharedPolicy, homeDir: env.homeDir, guardStateDir: env.stateDir, policyDbPath: env.dbPath },
    );
    expect(agyWarn).toEqual({ decision: 'ask' });
    handleAgyPostToolUse(
      {
        conversationId: 'p3-agy',
        workspacePaths: [env.repoDir],
        toolCall: { name: 'read_file', args: { Path: path.join(env.nestedDir, 'App.swift') } },
      },
      { homeDir: env.homeDir, guardStateDir: env.stateDir, policyDbPath: env.dbPath },
    );
    const agyPreInv = handleAgyPreInvocation(
      { conversationId: 'p3-agy', workspacePaths: [env.repoDir] },
      { homeDir: env.homeDir, guardStateDir: env.stateDir, policyDbPath: env.dbPath },
    ) as { injectSteps?: Array<{ systemMessage?: { systemMessage?: string } }> };
    const agyMsg = agyPreInv.injectSteps?.[0]?.systemMessage?.systemMessage ?? '';
    expect(agyMsg).toContain('MainActor');
    expect(agyMsg).toContain('TODO_TEMP');

    // AGY BypassSandbox + confirm-git-commit 放行后绝不跳过 skill-gate
    const agySeenLabels: string[] = [];
    const agyCommit = await handleAgyPreToolUse(
      {
        conversationId: 'p3-agy',
        workspacePaths: [env.repoDir],
        toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "agy"', BypassSandbox: true } },
      },
      {
        policy: sharedPolicy,
        homeDir: env.homeDir,
        guardStateDir: env.stateDir,
        policyDbPath: env.dbPath,
        requestInteraction: async (req) => {
          agySeenLabels.push(req.policyRuleLabel ?? '');
          return { requestId: req.requestId, action: 'deny', reason: '需先跑构建' };
        },
      },
    );
    expect(agySeenLabels).toEqual(['skill-gate:macos-build']);
    expect(agyCommit.decision).toBe('deny');
    if (agyCommit.decision !== 'deny') throw new Error('unreachable');
    expect(agyCommit.reason).toContain(env.scriptPath);

    // --- 3B. Claude Code ---
    const claudeEdit = await handleClaudeHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'p3-claude',
        cwd: env.nestedDir,
        tool_name: 'Edit',
        tool_input: { file_path: 'App.swift', new_string: '// TODO_TEMP\nlet x = 1;' },
      },
      { policy: sharedPolicy, homeDir: env.homeDir, guardStateDir: env.stateDir, policyDbPath: env.dbPath, sendBeacon: () => undefined },
    );
    expect(claudeEdit.stdoutJson).toMatchObject({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        additionalContext: expect.stringContaining('MainActor'),
      },
    });
    const claudeLabels: string[] = [];
    const claudeCommit = await handleClaudeHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'p3-claude',
        cwd: env.repoDir,
        tool_name: 'Bash',
        tool_input: { command: 'git commit -m "cl"' },
      },
      {
        policy: sharedPolicy,
        homeDir: env.homeDir,
        guardStateDir: env.stateDir,
        policyDbPath: env.dbPath,
        sendBeacon: () => undefined,
        requestInteraction: async (req) => {
          claudeLabels.push(req.policyRuleLabel ?? '');
          if (req.policyRuleLabel === 'confirm-git-commit') {
            return { requestId: req.requestId, action: 'allow' };
          }
          return { requestId: req.requestId, action: 'allow' };
        },
      },
    );
    expect(claudeLabels).toEqual(['confirm-git-commit', 'skill-gate:macos-build']);
    expect(claudeCommit.stdoutJson).toMatchObject({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'allow',
      },
    });

    // --- 3C. Codex ---
    const codexEdit = await handleCodexHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'p3-codex',
        cwd: env.nestedDir,
        tool_name: 'apply_patch',
        tool_input: {
          input: '*** Begin Patch\n*** Update File: App.swift\n@@\n+// TODO_TEMP\n*** End Patch',
        },
      },
      { policy: sharedPolicy, homeDir: env.homeDir, guardStateDir: env.stateDir, policyDbPath: env.dbPath, sendBeacon: () => undefined },
    );
    expect(codexEdit.stdoutJson).toMatchObject({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        additionalContext: expect.stringContaining('MainActor'),
      },
    });
    const codexDenyForce = await handleCodexHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'p3-codex',
        cwd: env.repoDir,
        tool_name: 'shell_command',
        tool_input: { command: ['zsh', '-lc', 'git push --force origin main'] },
      },
      { policy: sharedPolicy, homeDir: env.homeDir, guardStateDir: env.stateDir, policyDbPath: env.dbPath, sendBeacon: () => undefined },
    );
    expect(codexDenyForce.stdoutJson).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: '【仓库安全拦截】禁止强制推送远端分支',
      },
    });

    // --- 3D. Copilot ---
    const copilotEdit = await handleCopilotHook(
      {
        sessionId: 'p3-copilot',
        cwd: env.nestedDir,
        toolName: 'edit',
        toolArgs: { path: 'App.swift', new_string: '// TODO_TEMP' },
      },
      {
        eventName: 'preToolUse',
        policy: sharedPolicy,
        homeDir: env.homeDir,
        guardStateDir: env.stateDir,
        policyDbPath: env.dbPath,
        sendBeacon: () => undefined,
      },
    );
    expect(copilotEdit.stdoutJson).toMatchObject({
      permissionDecision: 'allow',
      additionalContext: expect.stringContaining('MainActor'),
    });
    const copilotConfirmDeny = await handleCopilotHook(
      {
        sessionId: 'p3-copilot',
        cwd: env.repoDir,
        toolName: 'bash',
        toolArgs: { command: 'git commit -m "cp"' },
      },
      {
        eventName: 'preToolUse',
        policy: sharedPolicy,
        homeDir: env.homeDir,
        guardStateDir: env.stateDir,
        policyDbPath: env.dbPath,
        sendBeacon: () => undefined,
      },
    );
    expect(copilotConfirmDeny.stdoutJson).toMatchObject({
      permissionDecision: 'deny',
      permissionDecisionReason: expect.stringContaining('Copilot CLI 无交互确认弹窗'),
    });
  });
});
