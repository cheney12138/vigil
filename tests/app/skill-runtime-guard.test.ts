import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { afterEach, describe, expect, it } from 'vitest';

import { writeExecutableSkillSync } from '../../src/adapters/managed-artifacts/fs-executable-skill-store.js';
import { enqueueHeadlessSteeringSync } from '../../src/adapters/headless-steering/fs-steering-store.js';
import {
  handleAgyPostToolUse,
  handleAgyPreInvocation,
  handleAgyPreToolUse,
} from '../../src/app/agy-hook.js';
import { handleClaudeHook } from '../../src/app/claude-hook.js';
import { handleCodexHook } from '../../src/app/codex-hook.js';
import { handleCopilotHook } from '../../src/app/copilot-hook.js';
import {
  evaluateSkillRuntimePreToolGuard,
  recordSkillRuntimeToolOutcome,
} from '../../src/app/skill-runtime-guard.js';
import type { InteractionRequest } from '../../src/ports/index.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix = 'vigil-skill-guard-'): Promise<string> {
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

async function setupProjectWithSkill(options: {
  readonly deliveryGateEnabled: boolean;
  readonly fileScopes?: readonly string[];
}): Promise<{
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
  await mkdir(path.join(repoDir, 'docs'), { recursive: true });
  await mkdir(smartflowDir, { recursive: true });

  const written = writeExecutableSkillSync(
    {
      slug: 'macos-build',
      assetId: 'asset-skill-macos-build',
      title: 'macOS 构建与测试',
      description: '构建并运行 macOS Swift 包单测',
      projectName: 'repo',
      projectCwd: repoDir,
      fileScopes: options.fileScopes ?? ['macos/**'],
      deliveryGateEnabled: options.deliveryGateEnabled,
      steps: [
        'swift build --package-path macos',
        'swift test --package-path macos',
      ],
    },
    { homeDir },
  );

  return {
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
  readonly asset_id: string | null;
}> {
  const db = new DatabaseSync(dbPath);
  try {
    return db
      .prepare('SELECT rule_id, rule_kind, decision, agent, asset_id FROM policy_hits ORDER BY timestamp ASC')
      .all() as Array<{
      readonly rule_id: string;
      readonly rule_kind: string;
      readonly decision: string;
      readonly agent: string;
      readonly asset_id: string | null;
    }>;
  } finally {
    db.close();
  }
}

describe('skill-runtime-guard core', () => {
  it('1. 修改 macos/Foo.swift 后手敲 swift build 返回 JIT 轻推，且同会话二次手敲不再刷屏', async () => {
    const env = await setupProjectWithSkill({ deliveryGateEnabled: false });

    const editRes = evaluateSkillRuntimePreToolGuard({
      agent: 'claude-code',
      sessionId: 'sess-nudge-1',
      cwd: env.repoDir,
      toolName: 'edit_file',
      toolInput: { file_path: path.join(env.repoDir, 'macos', 'Foo.swift') },
      nowMs: 1_000_000,
      homeDir: env.homeDir,
      guardStateDir: env.stateDir,
      policyDbPath: env.dbPath,
    });
    expect(editRes).toEqual({ decision: 'allow' });

    const firstNudge = evaluateSkillRuntimePreToolGuard({
      agent: 'claude-code',
      sessionId: 'sess-nudge-1',
      cwd: env.repoDir,
      toolName: 'Bash',
      toolInput: { command: 'swift build --package-path macos' },
      nowMs: 1_001_000,
      homeDir: env.homeDir,
      guardStateDir: env.stateDir,
      policyDbPath: env.dbPath,
    });
    expect(firstNudge.decision).toBe('allow');
    expect(firstNudge.ruleId).toBe('skill-bypass:macos-build');
    expect(firstNudge.skillSlug).toBe('macos-build');
    expect(firstNudge.runCommand).toBe(`bash ${env.scriptPath}`);
    expect(firstNudge.additionalContext).toContain('vigil-macos-build');
    expect(firstNudge.additionalContext).toContain(env.scriptPath);

    // 同会话再次手敲另一步骤命令：不再重复轻推
    const secondCmd = evaluateSkillRuntimePreToolGuard({
      agent: 'claude-code',
      sessionId: 'sess-nudge-1',
      cwd: env.repoDir,
      toolName: 'Bash',
      toolInput: { command: 'swift test --package-path macos' },
      nowMs: 1_002_000,
      homeDir: env.homeDir,
      guardStateDir: env.stateDir,
      policyDbPath: env.dbPath,
    });
    expect(secondCmd).toEqual({ decision: 'allow' });

    const hits = readPolicyHits(env.dbPath);
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({
      rule_id: 'skill-bypass:macos-build',
      rule_kind: 'skill_runtime',
      decision: 'warn',
      asset_id: 'asset-skill-macos-build',
    });
  });

  it('2-4. deliveryGateEnabled=true 改 macos/Foo.swift 拦截 git commit；跑完脚本或全步骤后放行；再改 macos/Bar.swift 后失效重拦', async () => {
    const env = await setupProjectWithSkill({ deliveryGateEnabled: true });

    // 修改 macos/Foo.swift
    evaluateSkillRuntimePreToolGuard({
      agent: 'claude-code',
      sessionId: 'sess-gate-1',
      cwd: env.repoDir,
      toolName: 'Edit',
      toolInput: { file_path: 'macos/Foo.swift' },
      nowMs: 2_000_000,
      homeDir: env.homeDir,
      guardStateDir: env.stateDir,
      policyDbPath: env.dbPath,
    });

    // 未验提交 -> confirm
    const blockedCommit = evaluateSkillRuntimePreToolGuard({
      agent: 'claude-code',
      sessionId: 'sess-gate-1',
      cwd: env.repoDir,
      toolName: 'Bash',
      toolInput: { command: 'git commit -m "test"' },
      nowMs: 2_001_000,
      homeDir: env.homeDir,
      guardStateDir: env.stateDir,
      policyDbPath: env.dbPath,
    });
    expect(blockedCommit.decision).toBe('confirm');
    expect(blockedCommit.ruleId).toBe('skill-gate:macos-build');
    expect(blockedCommit.matchedFiles).toEqual(['macos/Foo.swift']);
    expect(blockedCommit.runCommand).toBe(`bash ${env.scriptPath}`);
    expect(blockedCommit.reason).toContain('macos/Foo.swift');
    expect(blockedCommit.reason).toContain('swift build --package-path macos');
    expect(blockedCommit.reason).toContain('swift test --package-path macos');
    expect(blockedCommit.reason).toContain(env.scriptPath);

    // 跑 scripts/run.sh：PreToolUse 仅登记 pending，不乐观放行；需 PostToolUse(isError: false) 后才放行 git commit
    const runScriptRes = evaluateSkillRuntimePreToolGuard({
      agent: 'claude-code',
      sessionId: 'sess-gate-1',
      cwd: env.repoDir,
      toolName: 'Bash',
      toolInput: { command: `bash ${env.scriptPath}` },
      nowMs: 2_002_000,
      homeDir: env.homeDir,
      guardStateDir: env.stateDir,
      policyDbPath: env.dbPath,
    });
    expect(runScriptRes).toEqual({ decision: 'allow' });

    const stillBlockedBeforeOutcome = evaluateSkillRuntimePreToolGuard({
      agent: 'claude-code',
      sessionId: 'sess-gate-1',
      cwd: env.repoDir,
      toolName: 'Bash',
      toolInput: { command: 'git commit -m "premature"' },
      nowMs: 2_002_500,
      homeDir: env.homeDir,
      guardStateDir: env.stateDir,
      policyDbPath: env.dbPath,
    });
    expect(stillBlockedBeforeOutcome.decision).toBe('confirm');

    recordSkillRuntimeToolOutcome({
      sessionId: 'sess-gate-1',
      cwd: env.repoDir,
      toolName: 'Bash',
      toolInput: { command: `bash ${env.scriptPath}` },
      isError: false,
      nowMs: 2_002_800,
      homeDir: env.homeDir,
      guardStateDir: env.stateDir,
    });

    const allowedCommit = evaluateSkillRuntimePreToolGuard({
      agent: 'claude-code',
      sessionId: 'sess-gate-1',
      cwd: env.repoDir,
      toolName: 'Bash',
      toolInput: { command: 'git commit -m "test"' },
      nowMs: 2_003_000,
      homeDir: env.homeDir,
      guardStateDir: env.stateDir,
      policyDbPath: env.dbPath,
    });
    expect(allowedCommit).toEqual({ decision: 'allow' });

    // 再次修改 macos/Bar.swift -> 之前通过标记自动失效
    evaluateSkillRuntimePreToolGuard({
      agent: 'claude-code',
      sessionId: 'sess-gate-1',
      cwd: env.repoDir,
      toolName: 'write_file',
      toolInput: { file_path: path.join(env.repoDir, 'macos', 'Bar.swift') },
      nowMs: 2_004_000,
      homeDir: env.homeDir,
      guardStateDir: env.stateDir,
      policyDbPath: env.dbPath,
    });

    const reBlockedCommit = evaluateSkillRuntimePreToolGuard({
      agent: 'claude-code',
      sessionId: 'sess-gate-1',
      cwd: env.repoDir,
      toolName: 'Bash',
      toolInput: { command: 'git commit -m "test 2"' },
      nowMs: 2_005_000,
      homeDir: env.homeDir,
      guardStateDir: env.stateDir,
      policyDbPath: env.dbPath,
    });
    expect(reBlockedCommit.decision).toBe('confirm');
    expect(reBlockedCommit.matchedFiles).toEqual(['macos/Foo.swift', 'macos/Bar.swift']);

    // 通过 recordSkillRuntimeToolOutcome 失败一次不计通过，成功跑完所有步骤才放行
    recordSkillRuntimeToolOutcome({
      sessionId: 'sess-gate-1',
      cwd: env.repoDir,
      toolName: 'Bash',
      toolInput: { command: 'swift build --package-path macos' },
      isError: true,
      nowMs: 2_006_000,
      homeDir: env.homeDir,
      guardStateDir: env.stateDir,
    });
    recordSkillRuntimeToolOutcome({
      sessionId: 'sess-gate-1',
      cwd: env.repoDir,
      toolName: 'Bash',
      toolInput: { command: 'swift build --package-path macos' },
      isError: false,
      nowMs: 2_007_000,
      homeDir: env.homeDir,
      guardStateDir: env.stateDir,
    });
    // 只跑了第 1 步，仍未跑第 2 步 -> 仍拦，且精确点出漏跑的第 2 步而非第 1 步
    const partialCommit = evaluateSkillRuntimePreToolGuard({
      agent: 'claude-code',
      sessionId: 'sess-gate-1',
      cwd: env.repoDir,
      toolName: 'Bash',
      toolInput: { command: 'git commit -m "partial"' },
      nowMs: 2_008_000,
      homeDir: env.homeDir,
      guardStateDir: env.stateDir,
      policyDbPath: env.dbPath,
    });
    expect(partialCommit.decision).toBe('confirm');
    expect(partialCommit.reason).toContain('swift test --package-path macos');
    expect(partialCommit.reason).not.toContain('swift build --package-path macos');

    recordSkillRuntimeToolOutcome({
      sessionId: 'sess-gate-1',
      cwd: env.repoDir,
      toolName: 'Bash',
      toolInput: { command: 'swift test --package-path macos' },
      isError: false,
      nowMs: 2_009_000,
      homeDir: env.homeDir,
      guardStateDir: env.stateDir,
    });

    expect(
      evaluateSkillRuntimePreToolGuard({
        agent: 'claude-code',
        sessionId: 'sess-gate-1',
        cwd: env.repoDir,
        toolName: 'Bash',
        toolInput: { command: 'git commit -m "all steps passed"' },
        nowMs: 2_010_000,
        homeDir: env.homeDir,
        guardStateDir: env.stateDir,
        policyDbPath: env.dbPath,
      }),
    ).toEqual({ decision: 'allow' });
  });

  it('5. 修改不相关目录 docs/README.md 时 git commit 直接放行不误拦', async () => {
    const env = await setupProjectWithSkill({ deliveryGateEnabled: true });

    evaluateSkillRuntimePreToolGuard({
      agent: 'claude-code',
      sessionId: 'sess-docs-1',
      cwd: env.repoDir,
      toolName: 'edit_file',
      toolInput: { file_path: 'docs/README.md' },
      nowMs: 3_000_000,
      homeDir: env.homeDir,
      guardStateDir: env.stateDir,
      policyDbPath: env.dbPath,
    });

    const commitRes = evaluateSkillRuntimePreToolGuard({
      agent: 'claude-code',
      sessionId: 'sess-docs-1',
      cwd: env.repoDir,
      toolName: 'Bash',
      toolInput: { command: 'git commit -m "docs update"' },
      nowMs: 3_001_000,
      homeDir: env.homeDir,
      guardStateDir: env.stateDir,
      policyDbPath: env.dbPath,
    });
    expect(commitRes).toEqual({ decision: 'allow' });
  });

  it('6. VITEST 未传隔离路径时默认静默放行，绝不写宿主目录', () => {
    const res = evaluateSkillRuntimePreToolGuard({
      agent: 'claude-code',
      sessionId: 'sess-vitest-isolated',
      cwd: process.cwd(),
      toolName: 'Bash',
      toolInput: { command: 'git commit -m "should bypass"' },
    });
    expect(res).toEqual({ decision: 'allow' });

    expect(() =>
      recordSkillRuntimeToolOutcome({
        sessionId: 'sess-vitest-isolated',
        cwd: process.cwd(),
        toolName: 'Bash',
        toolInput: { command: 'npm run typecheck' },
        isError: false,
      }),
    ).not.toThrow();
  });
});

describe('host hook integrations', () => {
  it('Claude Hook: PreToolUse 合并 JIT 轻推与软纠偏，L3 提交门禁走灵动岛交互审批，PostToolUse 记录通过状态', async () => {
    const env = await setupProjectWithSkill({ deliveryGateEnabled: true });
    const steeringDir = path.join(env.homeDir, '.agentpulse', 'steering');
    // 1) Edit macos/Foo.swift
    await handleClaudeHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'cl-1',
        cwd: env.repoDir,
        tool_name: 'Edit',
        tool_input: { file_path: 'macos/Foo.swift' },
      },
      {
        homeDir: env.homeDir,
        guardStateDir: env.stateDir,
        policyDbPath: env.dbPath,
        steeringDir,
        sendBeacon: () => undefined,
      },
    );

    enqueueHeadlessSteeringSync({
      cwd: env.repoDir,
      sessionId: 'cl-1',
      mode: 'soft_inject',
      message: '注意命名规范',
      steeringDir,
    });

    // 2) 手敲 swift build -> 返回合并后的 additionalContext
    const nudgeRes = await handleClaudeHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'cl-1',
        cwd: env.repoDir,
        tool_name: 'Bash',
        tool_input: { command: 'swift build --package-path macos' },
      },
      {
        homeDir: env.homeDir,
        guardStateDir: env.stateDir,
        policyDbPath: env.dbPath,
        steeringDir,
        sendBeacon: () => undefined,
      },
    );
    const nudgeCtx = (nudgeRes.stdoutJson?.hookSpecificOutput as { additionalContext?: string })
      ?.additionalContext;
    expect(nudgeCtx).toContain('注意命名规范');
    expect(nudgeCtx).toContain('vigil-macos-build');

    // 3) git commit 触发灵动岛 confirm，用户拒绝时返回含 runCommand 的引导原因
    const requests: InteractionRequest[] = [];
    const denyRes = await handleClaudeHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'cl-1',
        cwd: env.repoDir,
        tool_name: 'Bash',
        tool_input: { command: 'git commit -m "wip"' },
      },
      {
        homeDir: env.homeDir,
        guardStateDir: env.stateDir,
        policyDbPath: env.dbPath,
        steeringDir,
        sendBeacon: () => undefined,
        requestInteraction: async (req) => {
          requests.push(req);
          return { requestId: req.requestId, action: 'deny', reason: '请先验证' };
        },
      },
    );
    expect(requests).toHaveLength(1);
    expect(requests[0]?.presentationMode).toBe('policy_gate');
    expect(denyRes.stdoutJson).toMatchObject({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: expect.stringContaining(`bash ${env.scriptPath}`),
      },
    });

    // 4) 用户点击允许 -> 记录 override_allow (allow) 并放行
    const allowRes = await handleClaudeHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'cl-1',
        cwd: env.repoDir,
        tool_name: 'Bash',
        tool_input: { command: 'git commit -m "override"' },
      },
      {
        homeDir: env.homeDir,
        guardStateDir: env.stateDir,
        policyDbPath: env.dbPath,
        steeringDir,
        sendBeacon: () => undefined,
        requestInteraction: async (req) => ({ requestId: req.requestId, action: 'allow' }),
      },
    );
    expect(allowRes.stdoutJson).toMatchObject({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'allow',
      },
    });
    const hits = readPolicyHits(env.dbPath);
    expect(hits.some((h) => h.rule_id === 'skill-gate:macos-build' && h.decision === 'allow')).toBe(
      true,
    );

    // 5) daemon 离线 (fallback_native) -> 安全降级返回 {}
    const offlineRes = await handleClaudeHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'cl-1',
        cwd: env.repoDir,
        tool_name: 'Bash',
        tool_input: { command: 'git commit -m "offline"' },
      },
      {
        homeDir: env.homeDir,
        guardStateDir: env.stateDir,
        policyDbPath: env.dbPath,
        steeringDir,
        sendBeacon: () => undefined,
        requestInteraction: async (req) => ({ requestId: req.requestId, action: 'fallback_native' }),
      },
    );
    expect(offlineRes.stdoutJson).toBeUndefined();

    // 6) PostToolUse 执行固化脚本成功 -> 之后 git commit 不再拦截
    await handleClaudeHook(
      {
        hook_event_name: 'PostToolUse',
        session_id: 'cl-1',
        cwd: env.repoDir,
        tool_name: 'Bash',
        tool_input: { command: `bash ${env.scriptPath}` },
      },
      {
        homeDir: env.homeDir,
        guardStateDir: env.stateDir,
        policyDbPath: env.dbPath,
        sendBeacon: () => undefined,
      },
    );
    const afterPass = await handleClaudeHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'cl-1',
        cwd: env.repoDir,
        tool_name: 'Bash',
        tool_input: { command: 'git commit -m "verified"' },
      },
      {
        homeDir: env.homeDir,
        guardStateDir: env.stateDir,
        policyDbPath: env.dbPath,
        steeringDir,
        sendBeacon: () => undefined,
        requestInteraction: async () => {
          throw new Error('should not prompt after script passed');
        },
      },
    );
    expect(afterPass.stdoutJson).toBeUndefined();
  });

  it('Codex Hook: 支持 apply_patch + 壳命令解包 JIT 轻推、auto_review 不旁路 L3 门禁与 always_allow 不写 vigil.rules', async () => {
    const env = await setupProjectWithSkill({ deliveryGateEnabled: true });
    const codexRoot = path.join(env.homeDir, '.codex');
    await mkdir(codexRoot, { recursive: true });
    await writeFile(path.join(codexRoot, 'config.toml'), 'approvals_reviewer = "auto_review"\n', 'utf8');

    // 1) apply_patch 修改 macos/Foo.swift
    await handleCodexHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'cx-1',
        cwd: env.repoDir,
        tool_name: 'apply_patch',
        tool_input: { input: '*** Begin Patch\n*** Update File: macos/Foo.swift\n@@\n+let a = 1\n*** End Patch' },
      },
      {
        homeDir: env.homeDir,
        guardStateDir: env.stateDir,
        policyDbPath: env.dbPath,
        codexRoot,
        sendBeacon: () => undefined,
      },
    );

    // 2) 手敲 swift build -> 返回 additionalContext
    const nudgeRes = await handleCodexHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'cx-1',
        cwd: env.repoDir,
        tool_name: 'shell',
        tool_input: { command: ['zsh', '-lc', 'swift build --package-path macos'] },
      },
      {
        homeDir: env.homeDir,
        guardStateDir: env.stateDir,
        policyDbPath: env.dbPath,
        codexRoot,
        sendBeacon: () => undefined,
      },
    );
    expect(nudgeRes.stdoutJson).toMatchObject({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        additionalContext: expect.stringContaining('vigil-macos-build'),
      },
    });

    // 3) git commit 不被 auto_review 旁路，触发灵动岛 always_allow 且不把 git commit 写入 vigil.rules
    const alwaysAllowRes = await handleCodexHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'cx-1',
        cwd: env.repoDir,
        tool_name: 'shell',
        tool_input: { command: ['zsh', '-lc', 'git commit -m "test"'] },
      },
      {
        homeDir: env.homeDir,
        guardStateDir: env.stateDir,
        policyDbPath: env.dbPath,
        codexRoot,
        sendBeacon: () => undefined,
        requestInteraction: async (req) => ({ requestId: req.requestId, action: 'always_allow' }),
      },
    );
    expect(alwaysAllowRes.stdoutJson).toMatchObject({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'allow',
      },
    });
    expect(existsSync(path.join(codexRoot, 'rules', 'vigil.rules'))).toBe(false);

    // 4) PostToolUse 执行固化脚本后 git commit 放行
    await handleCodexHook(
      {
        hook_event_name: 'PostToolUse',
        session_id: 'cx-1',
        cwd: env.repoDir,
        tool_name: 'shell',
        tool_input: { command: ['zsh', '-lc', `bash ${env.scriptPath}`] },
      },
      {
        homeDir: env.homeDir,
        guardStateDir: env.stateDir,
        policyDbPath: env.dbPath,
        codexRoot,
        sendBeacon: () => undefined,
      },
    );

    const postPassRes = await handleCodexHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'cx-1',
        cwd: env.repoDir,
        tool_name: 'shell',
        tool_input: { command: ['zsh', '-lc', 'git commit -m "verified"'] },
      },
      {
        homeDir: env.homeDir,
        guardStateDir: env.stateDir,
        policyDbPath: env.dbPath,
        codexRoot,
        sendBeacon: () => undefined,
        requestInteraction: async () => {
          throw new Error('should not prompt after PostToolUse run.sh');
        },
      },
    );
    expect(postPassRes.stdoutJson).toBeUndefined();
  });

  it('AGY Hook: JIT 轻推走 0ms ask + PreInvocation 投递审计，L3 门禁走阻塞灵动岛 confirm，run.sh 经 PostToolUse 标记已验证', async () => {
    const env = await setupProjectWithSkill({ deliveryGateEnabled: true });

    // 1) write_to_file 修改 macos/Foo.swift（退回 ask 但更新账本）
    const editDecision = await handleAgyPreToolUse(
      { toolCall: { name: 'write_to_file', args: { TargetFile: 'macos/Foo.swift' } } },
      {
        sessionId: 'agy-1',
        cwd: env.repoDir,
        homeDir: env.homeDir,
        guardStateDir: env.stateDir,
        policyDbPath: env.dbPath,
        requestInteraction: async () => {
          throw new Error('should not block file mutation');
        },
      },
    );
    expect(editDecision).toEqual({ decision: 'ask' });

    // 2) 手敲 swift build -> 0ms 返回 ask 并暂存纸条，经 PreInvocation 真投递后记 skill_runtime 审计
    const nudgeDecision = await handleAgyPreToolUse(
      { toolCall: { name: 'run_command', args: { CommandLine: 'swift build --package-path macos' } } },
      {
        sessionId: 'agy-1',
        cwd: env.repoDir,
        homeDir: env.homeDir,
        guardStateDir: env.stateDir,
        policyDbPath: env.dbPath,
        requestInteraction: async () => {
          throw new Error('should not block on JIT nudge');
        },
      },
    );
    expect(nudgeDecision).toEqual({ decision: 'ask' });

    const preInvRes = handleAgyPreInvocation(
      {},
      {
        sessionId: 'agy-1',
        cwd: env.repoDir,
        homeDir: env.homeDir,
        guardStateDir: env.stateDir,
        policyDbPath: env.dbPath,
      },
    );
    expect(preInvRes).toMatchObject({
      injectSteps: [
        {
          systemMessage: {
            systemMessage: expect.stringContaining('vigil-macos-build'),
          },
        },
      ],
    });

    // 3) git commit 触发灵动岛 confirm；拒绝时带 runCommand，允许时记 allow
    const denied = await handleAgyPreToolUse(
      { toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "test"' } } },
      {
        sessionId: 'agy-1',
        cwd: env.repoDir,
        homeDir: env.homeDir,
        guardStateDir: env.stateDir,
        policyDbPath: env.dbPath,
        requestInteraction: async (req) => ({ requestId: req.requestId, action: 'deny' }),
      },
    );
    expect(denied.decision).toBe('deny');
    if (denied.decision !== 'deny') throw new Error('unreachable');
    expect(denied.reason).toContain(`bash ${env.scriptPath}`);

    const allowed = await handleAgyPreToolUse(
      { toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "test"' } } },
      {
        sessionId: 'agy-1',
        cwd: env.repoDir,
        homeDir: env.homeDir,
        guardStateDir: env.stateDir,
        policyDbPath: env.dbPath,
        requestInteraction: async (req) => ({ requestId: req.requestId, action: 'allow' }),
      },
    );
    expect(allowed).toEqual({ decision: 'allow' });

    // 4) 运行 scripts/run.sh：PreToolUse 记 pending，PostToolUse(run_command, exitCode: 0) 后记入 passedSkillSlugs
    const scriptDecision = await handleAgyPreToolUse(
      { toolCall: { name: 'run_command', args: { CommandLine: `bash ${env.scriptPath}` } } },
      {
        sessionId: 'agy-1',
        cwd: env.repoDir,
        homeDir: env.homeDir,
        guardStateDir: env.stateDir,
        policyDbPath: env.dbPath,
      },
    );
    expect(scriptDecision).toEqual({ decision: 'ask' });

    const postRunRes = handleAgyPostToolUse(
      {
        toolCall: { name: 'run_command', args: { CommandLine: `bash ${env.scriptPath}` } },
        toolResult: { exitCode: 0 },
      },
      {
        sessionId: 'agy-1',
        cwd: env.repoDir,
        homeDir: env.homeDir,
        guardStateDir: env.stateDir,
        policyDbPath: env.dbPath,
      },
    );
    expect(postRunRes).toEqual({});

    const commitAfterScript = await handleAgyPreToolUse(
      { toolCall: { name: 'run_command', args: { CommandLine: 'git commit -m "clean"' } } },
      {
        sessionId: 'agy-1',
        cwd: env.repoDir,
        homeDir: env.homeDir,
        guardStateDir: env.stateDir,
        policyDbPath: env.dbPath,
        requestInteraction: async () => {
          throw new Error('should not prompt after run.sh');
        },
      },
    );
    expect(commitAfterScript).toEqual({ decision: 'ask' });

    const hits = readPolicyHits(env.dbPath);
    expect(hits.some((h) => h.rule_kind === 'skill_runtime' && h.decision === 'warn')).toBe(true);
    expect(hits.some((h) => h.rule_kind === 'delivery_contract' && h.decision === 'allow')).toBe(true);
  });

  it('Copilot Hook: preToolUse 输出 JIT 轻推，未验收前门禁安全返回 deny，postToolUse 记录脚本执行后放行', async () => {
    const env = await setupProjectWithSkill({ deliveryGateEnabled: true });

    await handleCopilotHook(
      {
        sessionId: 'cp-skill-1',
        cwd: env.repoDir,
        toolName: 'edit',
        toolArgs: { path: 'macos/Foo.swift' },
      },
      {
        eventName: 'preToolUse',
        homeDir: env.homeDir,
        guardStateDir: env.stateDir,
        policyDbPath: env.dbPath,
        sendBeacon: () => undefined,
      },
    );

    const nudgeRes = await handleCopilotHook(
      {
        sessionId: 'cp-skill-1',
        cwd: env.repoDir,
        toolName: 'bash',
        toolArgs: { command: 'swift build --package-path macos' },
      },
      {
        eventName: 'preToolUse',
        homeDir: env.homeDir,
        guardStateDir: env.stateDir,
        policyDbPath: env.dbPath,
        sendBeacon: () => undefined,
      },
    );
    expect(nudgeRes.stdoutJson).toMatchObject({
      permissionDecision: 'allow',
      additionalContext: expect.stringContaining('vigil-macos-build'),
    });

    const gateDenyRes = await handleCopilotHook(
      {
        sessionId: 'cp-skill-1',
        cwd: env.repoDir,
        toolName: 'bash',
        toolArgs: { command: 'git commit -m "wip"' },
      },
      {
        eventName: 'preToolUse',
        homeDir: env.homeDir,
        guardStateDir: env.stateDir,
        policyDbPath: env.dbPath,
        sendBeacon: () => undefined,
      },
    );
    expect(gateDenyRes.stdoutJson).toMatchObject({
      permissionDecision: 'deny',
      permissionDecisionReason: expect.stringContaining(env.scriptPath),
    });

    await handleCopilotHook(
      {
        sessionId: 'cp-skill-1',
        cwd: env.repoDir,
        toolName: 'bash',
        toolArgs: { command: `bash ${env.scriptPath}` },
        toolResult: { resultType: 'success' },
      },
      {
        eventName: 'postToolUse',
        homeDir: env.homeDir,
        guardStateDir: env.stateDir,
        policyDbPath: env.dbPath,
        sendBeacon: () => undefined,
      },
    );

    const afterPass = await handleCopilotHook(
      {
        sessionId: 'cp-skill-1',
        cwd: env.repoDir,
        toolName: 'bash',
        toolArgs: { command: 'git commit -m "ok"' },
      },
      {
        eventName: 'preToolUse',
        homeDir: env.homeDir,
        guardStateDir: env.stateDir,
        policyDbPath: env.dbPath,
        sendBeacon: () => undefined,
      },
    );
    expect(afterPass.stdoutJson).toEqual({ permissionDecision: 'allow' });

    // 确认 runtime-guards 目录确实写出了单会话账本文件
    const ledgerFiles = await readdir(env.stateDir);
    expect(ledgerFiles.some((name) => name.startsWith('skill-') && name.endsWith('.json'))).toBe(true);
  });
});
