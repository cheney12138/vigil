import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { enqueueHeadlessSteeringSync } from '../../src/adapters/headless-steering/fs-steering-store.js';
import { vigilProjectFileHintsPath } from '../../src/adapters/managed-artifacts/paths.js';
import { handleClaudeHook } from '../../src/app/claude-hook.js';
import { handleCodexHook } from '../../src/app/codex-hook.js';
import { handleCopilotHook } from '../../src/app/copilot-hook.js';
import { handleWorkBuddyHook } from '../../src/app/workbuddy-hook.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix = 'vigil-hooks-file-hint-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  delete process.env['VIGIL_RUNTIME_GUARDRAIL_HINTS'];
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
});

interface IsolatedEnv {
  readonly homeDir: string;
  readonly repoDir: string;
  readonly stateDir: string;
  readonly steeringDir: string;
  readonly dbPath: string;
}

async function setupEnvWithOrderHint(): Promise<IsolatedEnv> {
  const root = await makeTempDir();
  const homeDir = path.join(root, 'home');
  const repoDir = path.join(root, 'repo');
  const stateDir = path.join(root, 'guard-state');
  const steeringDir = path.join(homeDir, '.agentpulse', 'steering');
  const dbPath = path.join(root, 'smartflow', 'trace.db');

  await mkdir(path.join(repoDir, 'src', 'service'), { recursive: true });
  await mkdir(path.dirname(dbPath), { recursive: true });
  await writeFile(path.join(repoDir, 'src', 'service', 'Order.java'), 'public class Order {}\n', 'utf8');
  await writeFile(path.join(repoDir, 'src', 'service', 'Other.java'), 'public class Other {}\n', 'utf8');

  const fileHintsPath = vigilProjectFileHintsPath(repoDir, { homeDir });
  await mkdir(path.dirname(fileHintsPath), { recursive: true });
  await writeFile(
    fileHintsPath,
    JSON.stringify(
      {
        version: 1,
        rules: [
          {
            id: 'rule-order-tx',
            assetId: 'asset-order-tx',
            title: 'Order 状态流转必须校验乐观锁版本号',
            category: 'engineering_redline',
            files: ['src/service/Order.java'],
            reminder: '修改 Order 状态前请确认携带 version 条件，禁止覆盖并发更新。',
            antiPattern: '直接按主键 update 状态字段',
            enabled: true,
            createdAt: 1000,
            updatedAt: 2000,
          },
        ],
      },
      null,
      2,
    ),
    'utf8',
  );

  return { homeDir, repoDir, stateDir, steeringDir, dbPath };
}

describe('hooks file-hint pretool wiring', () => {
  it('Claude Code Hook: 首次 Read 命中返回非阻塞纸条，同会话 Edit 同一文件不重复，读无关文件不返回', async () => {
    const env = await setupEnvWithOrderHint();
    const deps = {
      homeDir: env.homeDir,
      guardStateDir: env.stateDir,
      policyDbPath: env.dbPath,
      steeringDir: env.steeringDir,
      now: () => 1_700_000_000_000,
      sendBeacon: () => undefined,
    };

    const firstRead = await handleClaudeHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'claude-sess-1',
        cwd: env.repoDir,
        tool_name: 'Read',
        tool_input: { file_path: path.join(env.repoDir, 'src', 'service', 'Order.java') },
      },
      deps,
    );

    const firstOut = firstRead.stdoutJson?.hookSpecificOutput as
      | { hookEventName?: string; permissionDecision?: string; additionalContext?: string }
      | undefined;
    expect(firstOut?.hookEventName).toBe('PreToolUse');
    expect(firstOut?.permissionDecision).not.toBe('deny');
    expect(firstOut?.additionalContext).toContain('【Vigil 项目避坑提醒');
    expect(firstOut?.additionalContext).toContain('Order 状态流转必须校验乐观锁版本号');

    const secondEdit = await handleClaudeHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'claude-sess-1',
        cwd: env.repoDir,
        tool_name: 'Edit',
        tool_input: { file_path: 'src/service/Order.java' },
      },
      deps,
    );
    expect(secondEdit.stdoutJson).toBeUndefined();

    const unrelatedRead = await handleClaudeHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'claude-sess-2',
        cwd: env.repoDir,
        tool_name: 'Read',
        tool_input: { file_path: 'src/service/Other.java' },
      },
      deps,
    );
    expect(unrelatedRead.stdoutJson).toBeUndefined();
  });

  it('WorkBuddy Hook: 与 Claude Code 共用链路且与软纠偏 additionalContext 正确合并', async () => {
    const env = await setupEnvWithOrderHint();
    enqueueHeadlessSteeringSync({
      cwd: env.repoDir,
      sessionId: 'wb-sess-1',
      mode: 'soft_inject',
      message: '优先核对单测覆盖',
      steeringDir: env.steeringDir,
    });

    const firstRead = await handleWorkBuddyHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'wb-sess-1',
        cwd: env.repoDir,
        tool_name: 'Read',
        tool_input: { file_path: 'src/service/Order.java' },
      },
      {
        homeDir: env.homeDir,
        guardStateDir: env.stateDir,
        policyDbPath: env.dbPath,
        steeringDir: env.steeringDir,
        now: () => 1_700_000_000_000,
        sendBeacon: () => undefined,
      },
    );

    const out = firstRead.stdoutJson?.hookSpecificOutput as
      | { hookEventName?: string; permissionDecision?: string; additionalContext?: string }
      | undefined;
    expect(out?.hookEventName).toBe('PreToolUse');
    expect(out?.permissionDecision).not.toBe('deny');
    expect(out?.additionalContext).toContain('优先核对单测覆盖');
    expect(out?.additionalContext).toContain('【Vigil 项目避坑提醒');
  });

  it('Codex Hook: 首次 read_file 命中返回非阻塞纸条，同会话 Edit/apply_patch 不重复，读无关文件不返回', async () => {
    const env = await setupEnvWithOrderHint();
    const deps = {
      homeDir: env.homeDir,
      guardStateDir: env.stateDir,
      policyDbPath: env.dbPath,
      steeringDir: env.steeringDir,
      now: () => 1_700_000_000_000,
      sendBeacon: () => undefined,
    };

    const firstRead = await handleCodexHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'codex-sess-1',
        cwd: env.repoDir,
        tool_name: 'read_file',
        tool_input: { file_path: 'src/service/Order.java' },
      },
      deps,
    );

    const firstOut = firstRead.stdoutJson?.hookSpecificOutput as
      | { hookEventName?: string; permissionDecision?: string; additionalContext?: string }
      | undefined;
    expect(firstOut?.hookEventName).toBe('PreToolUse');
    expect(firstOut?.permissionDecision).not.toBe('deny');
    expect(firstOut?.additionalContext).toContain('【Vigil 项目避坑提醒');
    expect(firstOut?.additionalContext).toContain('Order 状态流转必须校验乐观锁版本号');

    const secondEdit = await handleCodexHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'codex-sess-1',
        cwd: env.repoDir,
        tool_name: 'Edit',
        tool_input: { file_path: 'src/service/Order.java' },
      },
      deps,
    );
    expect(secondEdit.stdoutJson).toBeUndefined();

    const thirdPatch = await handleCodexHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'codex-sess-1',
        cwd: env.repoDir,
        tool_name: 'apply_patch',
        tool_input: {
          input: '*** Begin Patch\n*** Update File: src/service/Order.java\n@@\n+int v = 1;\n*** End Patch',
        },
      },
      deps,
    );
    expect(thirdPatch.stdoutJson).toBeUndefined();

    const unrelatedRead = await handleCodexHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'codex-sess-2',
        cwd: env.repoDir,
        tool_name: 'read_file',
        tool_input: { file_path: 'src/service/Other.java' },
      },
      deps,
    );
    expect(unrelatedRead.stdoutJson).toBeUndefined();
  });

  it('Copilot Hook: 首次 read_file 命中返回 allow+纸条，同会话 Edit 不重复，读无关文件仅 allow', async () => {
    const env = await setupEnvWithOrderHint();
    const deps = {
      eventName: 'preToolUse',
      homeDir: env.homeDir,
      guardStateDir: env.stateDir,
      policyDbPath: env.dbPath,
      steeringDir: env.steeringDir,
      now: () => 1_700_000_000_000,
      sendBeacon: () => undefined,
    };

    const firstRead = await handleCopilotHook(
      {
        sessionId: 'copilot-sess-1',
        cwd: env.repoDir,
        toolName: 'read_file',
        toolArgs: { path: 'src/service/Order.java' },
      },
      deps,
    );
    expect(firstRead.stdoutJson).toMatchObject({
      permissionDecision: 'allow',
      additionalContext: expect.stringContaining('【Vigil 项目避坑提醒'),
    });
    expect(String(firstRead.stdoutJson?.additionalContext ?? '')).toContain(
      'Order 状态流转必须校验乐观锁版本号',
    );

    const secondEdit = await handleCopilotHook(
      {
        sessionId: 'copilot-sess-1',
        cwd: env.repoDir,
        toolName: 'Edit',
        toolArgs: { path: 'src/service/Order.java' },
      },
      deps,
    );
    expect(secondEdit.stdoutJson).toEqual({ permissionDecision: 'allow' });

    const unrelatedRead = await handleCopilotHook(
      {
        sessionId: 'copilot-sess-2',
        cwd: env.repoDir,
        toolName: 'read_file',
        toolArgs: { path: 'src/service/Other.java' },
      },
      deps,
    );
    expect(unrelatedRead.stdoutJson).toEqual({ permissionDecision: 'allow' });
  });
});
