import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { AgentPulsePolicy } from '@agentpulse/policy';

// @ts-expect-error -- JS/untyped Pi extension with @ts-nocheck
import agentPulseBeacon, {
  evaluatePiCodeRules,
  loadRepoCodeRulesSync,
} from '../extensions/pi/agent-pulse-beacon.ts';
import { vigilProjectPolicyPath } from '../src/adapters/managed-artifacts/paths.js';
import { handleClaudeHook } from '../src/app/claude-hook.js';
import { handleCodexHook } from '../src/app/codex-hook.js';
import { handleDshHook } from '../src/app/dsh-hook.js';
import {
  evaluateFileMutationPreToolGuard,
  extractMutatedFilesFromToolInput,
} from '../src/app/policy-pretool-guard.js';
import { handleWorkBuddyHook } from '../src/app/workbuddy-hook.js';

const tempDirs: string[] = [];
const originalVigilHome = process.env['VIGIL_HOME'];

async function makeTempDir(prefix = 'vigil-pretool-code-rules-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makePiMock(cwd: string, sessionId = 'pi-pretool-sess') {
  const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<unknown> | unknown>();
  const pi = {
    on: (name: string, handler: (event: unknown, ctx: unknown) => Promise<unknown> | unknown) => {
      handlers.set(name, handler);
    },
    registerTool: () => undefined,
  };
  agentPulseBeacon(pi);
  const ctx = {
    sessionManager: {
      getSessionId: () => sessionId,
      getSessionFile: () => `/tmp/${sessionId}.jsonl`,
      getCwd: () => cwd,
    },
  };
  return { handlers, ctx };
}

const SAMPLE_POLICY: AgentPulsePolicy = {
  version: 1,
  commandGuards: [],
  deliveryContracts: [],
  codeRules: [
    {
      id: 'protect-env',
      files: ['.env', '.env.*', 'config/secrets/**'],
      exclude: ['.env.example'],
      protectPath: true,
      severity: 'red',
      reason: '禁止直接修改敏感环境配置',
      fixHint: '请改用 .env.example 或让用户在本地手动维护密钥。',
    },
    {
      id: 'no-node-fs-in-domain',
      files: ['src/domain/**'],
      forbidPattern: "['\"]node:(?:fs|child_process)['\"]",
      severity: 'red',
      reason: '领域内核严禁引入 Node I/O 模块',
      fixHint: '请通过 src/ports 定义端口并在 src/adapters 实现 I/O。',
    },
    {
      id: 'warn-console-log',
      files: ['src/**'],
      forbidPattern: '\\bconsole\\.log\\(',
      severity: 'amber',
      reason: '业务代码中避免残留 console.log',
      fixHint: '建议改用结构化 logger 或在提交前清理调试日志。',
    },
  ],
};

afterEach(async () => {
  if (originalVigilHome === undefined) {
    delete process.env['VIGIL_HOME'];
  } else {
    process.env['VIGIL_HOME'] = originalVigilHome;
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
});

describe('evaluateFileMutationPreToolGuard — 单元行为', () => {
  it('非文件写入类工具直接放行', () => {
    const readRes = evaluateFileMutationPreToolGuard({
      cwd: '/repo',
      toolName: 'Read',
      toolInput: { file_path: '/repo/.env' },
      policy: SAMPLE_POLICY,
    });
    expect(readRes).toEqual({ decision: 'allow', violations: [] });

    const bashRes = evaluateFileMutationPreToolGuard({
      cwd: '/repo',
      toolName: 'Bash',
      toolInput: { command: 'cat .env' },
      policy: SAMPLE_POLICY,
    });
    expect(bashRes).toEqual({ decision: 'allow', violations: [] });
  });

  it('命中 protectPath 受保护路径时物理拦截（exclude 豁免正常放行）', () => {
    const blocked = evaluateFileMutationPreToolGuard({
      cwd: '/repo',
      toolName: 'Write',
      toolInput: { file_path: '/repo/.env.production', content: 'API_KEY=secret' },
      policy: SAMPLE_POLICY,
    });
    expect(blocked.decision).toBe('deny');
    expect(blocked.violations).toHaveLength(1);
    expect(blocked.violations[0]?.ruleId).toBe('protect-env');
    expect(blocked.reason).toContain('安全规则拦截：');
    expect(blocked.reason).not.toContain('protect-env');
    expect(blocked.reason).toContain('.env.production');
    expect(blocked.reason).toContain('请改用 .env.example');

    const excluded = evaluateFileMutationPreToolGuard({
      cwd: '/repo',
      toolName: 'Write',
      toolInput: { file_path: '/repo/.env.example', content: 'API_KEY=' },
      policy: SAMPLE_POLICY,
    });
    expect(excluded).toEqual({ decision: 'allow', violations: [] });
  });

  it('覆盖 Edit / Write / MultiEdit / replace_file_content / NotebookEdit 的 forbidPattern 检查', () => {
    const editHit = evaluateFileMutationPreToolGuard({
      cwd: '/repo',
      toolName: 'Edit',
      toolInput: {
        file_path: '/repo/src/domain/engine.ts',
        old_string: 'export const x = 1;',
        new_string: "import { readFileSync } from 'node:fs';\nexport const x = 1;",
      },
      policy: SAMPLE_POLICY,
    });
    expect(editHit.decision).toBe('deny');
    expect(editHit.violations[0]?.ruleId).toBe('no-node-fs-in-domain');
    expect(editHit.reason).toContain('安全规则拦截：');
    expect(editHit.reason).not.toContain('no-node-fs-in-domain');
    expect(editHit.reason).toContain('src/domain/engine.ts');

    const multiEditHit = evaluateFileMutationPreToolGuard({
      cwd: '/repo',
      toolName: 'MultiEdit',
      toolInput: {
        file_path: 'src/domain/session.ts',
        edits: [
          { old_string: 'a', new_string: 'b' },
          { old_string: 'c', new_string: "const cp = require('node:child_process');" },
        ],
      },
      policy: SAMPLE_POLICY,
    });
    expect(multiEditHit.decision).toBe('deny');
    expect(multiEditHit.violations[0]?.ruleId).toBe('no-node-fs-in-domain');

    const replaceHit = evaluateFileMutationPreToolGuard({
      cwd: '/repo',
      toolName: 'replace_file_content',
      toolInput: {
        TargetFile: '/repo/src/domain/rules.ts',
        ReplacementContent: "import fs from 'node:fs';",
      },
      policy: SAMPLE_POLICY,
    });
    expect(replaceHit.decision).toBe('deny');

    const notebookHit = evaluateFileMutationPreToolGuard({
      cwd: '/repo',
      toolName: 'NotebookEdit',
      toolInput: {
        notebook_path: '/repo/src/domain/demo.ipynb',
        new_source: "import { exec } from 'node:child_process';",
      },
      policy: SAMPLE_POLICY,
    });
    expect(notebookHit.decision).toBe('deny');
  });

  it('精确解析 apply_patch（*** Update/Add/Delete File 与 +++ b/）且仅检查新增 + 行', () => {
    const patchWithRed = [
      '*** Begin Patch',
      '*** Update File: src/domain/safe.ts',
      '@@ -1,2 +1,2 @@',
      "-import { readFileSync } from 'node:fs';",
      '+export const clean = true;',
      '*** Add File: src/domain/unsafe.ts',
      "+import { readFileSync } from 'node:fs';",
      '+export const bad = readFileSync;',
      '*** End Patch',
    ].join('\n');

    const extracted = extractMutatedFilesFromToolInput('apply_patch', { input: patchWithRed }, '/repo');
    expect(extracted).toEqual([
      { path: 'src/domain/safe.ts', content: 'export const clean = true;' },
      {
        path: 'src/domain/unsafe.ts',
        content: "import { readFileSync } from 'node:fs';\nexport const bad = readFileSync;",
      },
    ]);

    const patchHit = evaluateFileMutationPreToolGuard({
      cwd: '/repo',
      toolName: 'apply_patch',
      toolInput: { input: patchWithRed },
      policy: SAMPLE_POLICY,
    });
    expect(patchHit.decision).toBe('deny');
    expect(patchHit.violations[0]?.filePath).toBe('src/domain/unsafe.ts');

    // 删除旧的违规行但新增行合法时应放行
    const cleanupOnlyPatch = [
      '*** Begin Patch',
      '*** Update File: src/domain/safe.ts',
      '@@ -1,2 +1,2 @@',
      "-import { readFileSync } from 'node:fs';",
      '+export const clean = true;',
      '*** End Patch',
    ].join('\n');
    expect(
      evaluateFileMutationPreToolGuard({
        cwd: '/repo',
        toolName: 'apply_patch',
        toolInput: { input: cleanupOnlyPatch },
        policy: SAMPLE_POLICY,
      }),
    ).toEqual({ decision: 'allow', violations: [] });

    // Unified diff +++ b/ 路径与 Delete File 命中 protectPath
    const unifiedPatch = [
      '--- a/src/domain/u.ts',
      '+++ b/src/domain/u.ts',
      '@@ -1 +1 @@',
      "+import fs from 'node:fs';",
    ].join('\n');
    expect(
      evaluateFileMutationPreToolGuard({
        cwd: '/repo',
        toolName: 'patch_file',
        toolInput: { patch: unifiedPatch },
        policy: SAMPLE_POLICY,
      }).decision,
    ).toBe('deny');

    const deleteProtectedPatch = ['*** Begin Patch', '*** Delete File: .env', '*** End Patch'].join(
      '\n',
    );
    expect(
      evaluateFileMutationPreToolGuard({
        cwd: '/repo',
        toolName: 'apply_patch',
        toolInput: { input: deleteProtectedPatch },
        policy: SAMPLE_POLICY,
      }).decision,
    ).toBe('deny');
  });

  it('默认跳过注释行，仅 amber 违规时返回 warn 与 additionalContext', () => {
    const commentOnly = evaluateFileMutationPreToolGuard({
      cwd: '/repo',
      toolName: 'Edit',
      toolInput: {
        file_path: 'src/domain/note.ts',
        new_string: [
          "// 禁止 import fs from 'node:fs'",
          "# import { readFileSync } from 'node:fs'",
          "/* 'node:child_process' */",
          'export const ok = 1;',
        ].join('\n'),
      },
      policy: SAMPLE_POLICY,
    });
    expect(commentOnly).toEqual({ decision: 'allow', violations: [] });

    const amberOnly = evaluateFileMutationPreToolGuard({
      cwd: '/repo',
      toolName: 'Write',
      toolInput: {
        file_path: 'src/app/feature.ts',
        content: 'export function run() {\n  console.log("debug");\n}\n',
      },
      policy: SAMPLE_POLICY,
    });
    expect(amberOnly.decision).toBe('warn');
    expect(amberOnly.violations).toHaveLength(1);
    expect(amberOnly.additionalContext).toContain('代码规范提醒：');
    expect(amberOnly.additionalContext).not.toContain('warn-console-log');
    expect(amberOnly.additionalContext).toContain('建议改用结构化 logger');
  });
});

describe('全 Agent 真实 ~/.vigil/projects/<slug>/rules.json PreToolUse 物理拦截', () => {
  it('Claude Code / WorkBuddy / DSH / Codex 在临时 rules.json 下物理阻断 red 并提醒 amber', async () => {
    const root = await makeTempDir();
    const fakeHome = path.join(root, 'home');
    const repoDir = path.join(root, 'my-repo');
    await mkdir(path.join(repoDir, 'src', 'domain'), { recursive: true });
    await mkdir(path.join(repoDir, 'src', 'app'), { recursive: true });

    const privateRulesPath = vigilProjectPolicyPath(repoDir, { homeDir: fakeHome });
    await mkdir(path.dirname(privateRulesPath), { recursive: true });
    await writeFile(privateRulesPath, JSON.stringify(SAMPLE_POLICY, null, 2), 'utf8');

    // 1) Claude Code: red forbidPattern -> permissionDecision: deny
    const claudeDeny = await handleClaudeHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'claude-code-1',
        cwd: repoDir,
        tool_name: 'Edit',
        tool_input: {
          file_path: path.join(repoDir, 'src', 'domain', 'bad.ts'),
          old_string: 'x',
          new_string: "import { readFileSync } from 'node:fs';",
        },
      },
      { homeDir: fakeHome, sendBeacon: () => undefined },
    );
    expect(claudeDeny.stdoutJson).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: expect.stringContaining('安全规则拦截：'),
      },
    });
    expect(
      (claudeDeny.stdoutJson?.hookSpecificOutput as Record<string, unknown>).permissionDecisionReason,
    ).not.toContain('no-node-fs-in-domain');

    // 2) WorkBuddy: red protectPath -> permissionDecision: deny
    const wbDeny = await handleWorkBuddyHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'wb-1',
        cwd: repoDir,
        tool_name: 'Write',
        tool_input: {
          file_path: path.join(repoDir, 'config', 'secrets', 'token.json'),
          content: '{"token":"abc"}',
        },
      },
      { homeDir: fakeHome, sendBeacon: () => undefined },
    );
    expect(wbDeny.stdoutJson).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: expect.stringContaining('安全规则拦截：'),
      },
    });
    expect(
      (wbDeny.stdoutJson?.hookSpecificOutput as Record<string, unknown>).permissionDecisionReason,
    ).not.toContain('protect-env');

    // 3) DSH: amber -> 放行并附带 additionalContext
    const dshWarn = await handleDshHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'dsh-1',
        cwd: repoDir,
        tool_name: 'write_file',
        tool_input: {
          file_path: path.join(repoDir, 'src', 'app', 'debug.ts'),
          content: 'console.log("hello");',
        },
      },
      { homeDir: fakeHome, sendBeacon: () => undefined },
    );
    expect(dshWarn.stdoutJson).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        additionalContext: expect.stringContaining('代码规范提醒：'),
      },
    });

    // 4) Codex: apply_patch red -> 即使 config.toml 配了 guardian_subagent 仍物理拦截
    const codexConfig = path.join(root, 'codex-config.toml');
    await writeFile(codexConfig, 'approvals_reviewer = "guardian_subagent"\n', 'utf8');

    const codexDeny = await handleCodexHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'codex-1',
        cwd: repoDir,
        tool_name: 'apply_patch',
        tool_input: {
          input: [
            '*** Begin Patch',
            '*** Add File: src/domain/leak.ts',
            "+import { execSync } from 'node:child_process';",
            '*** End Patch',
          ].join('\n'),
        },
      },
      { homeDir: fakeHome, configTomlPath: codexConfig, sendBeacon: () => undefined },
    );
    expect(codexDeny.stdoutJson).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: expect.stringContaining('安全规则拦截：'),
      },
    });

    // 5) Codex: amber -> 放行并附带 additionalContext
    const codexWarn = await handleCodexHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'codex-1',
        cwd: repoDir,
        tool_name: 'apply_patch',
        tool_input: {
          input: [
            '*** Begin Patch',
            '*** Update File: src/app/ok.ts',
            '@@ -1 +1 @@',
            '-const a = 1;',
            '+console.log(1);',
            '*** End Patch',
          ].join('\n'),
        },
      },
      { homeDir: fakeHome, configTomlPath: codexConfig, sendBeacon: () => undefined },
    );
    expect(codexWarn.stdoutJson).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        additionalContext: expect.stringContaining('代码规范提醒：'),
      },
    });

    // 6) 合法写入：0ms 放行，无输出
    const cleanRes = await handleClaudeHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'claude-code-1',
        cwd: repoDir,
        tool_name: 'Edit',
        tool_input: {
          file_path: path.join(repoDir, 'src', 'domain', 'clean.ts'),
          old_string: '1',
          new_string: '// import "node:fs" (comment only)\nexport const clean = 2;',
        },
      },
      { homeDir: fakeHome, sendBeacon: () => undefined },
    );
    expect(cleanRes.stdoutJson).toBeUndefined();
  });

  it('Pi Beacon 在 tool_call 中执行 3 层 codeRules 检查并物理拦截 edit / write', async () => {
    const root = await makeTempDir();
    const fakeHome = path.join(root, 'home');
    const vigilRoot = path.join(root, 'vigil-home');
    const repoDir = path.join(root, 'pi-repo');
    await mkdir(path.join(fakeHome, '.agentpulse'), { recursive: true });
    await mkdir(path.join(repoDir, '.agentpulse'), { recursive: true });
    await mkdir(path.join(repoDir, 'src', 'domain'), { recursive: true });

    // Global 规则
    await writeFile(
      path.join(fakeHome, '.agentpulse', 'rules.json'),
      JSON.stringify({
        codeRules: [
          {
            id: 'global-disable-me',
            files: ['src/**'],
            forbidPattern: 'legacyCall',
            severity: 'red',
            reason: 'global rule',
          },
          {
            id: 'protect-env',
            files: ['.env'],
            protectPath: true,
            severity: 'red',
            reason: 'Global 禁止改 .env',
          },
        ],
      }),
      'utf8',
    );

    // Private Project (~/.vigil/projects/<slug>/rules.json)
    const privateRulesPath = vigilProjectPolicyPath(repoDir, { vigilRoot });
    await mkdir(path.dirname(privateRulesPath), { recursive: true });
    await writeFile(
      privateRulesPath,
      JSON.stringify({
        codeRules: [
          {
            id: 'no-node-fs-in-domain',
            files: ['src/domain/**'],
            forbidPattern: "['\"]node:fs['\"]",
            severity: 'red',
            reason: '领域内核禁止依赖 node:fs',
          },
          {
            id: 'amber-todo',
            files: ['src/**'],
            forbidPattern: 'FIXME_NOW',
            severity: 'amber',
            reason: '请记得清理 FIXME_NOW',
          },
        ],
      }),
      'utf8',
    );

    // Repo 覆写 / 禁用
    await writeFile(
      path.join(repoDir, '.agentpulse', 'rules.json'),
      JSON.stringify({
        codeRules: [
          {
            id: 'global-disable-me',
            files: ['src/**'],
            forbidPattern: 'legacyCall',
            severity: 'red',
            reason: 'disabled by repo',
            enabled: false,
          },
        ],
      }),
      'utf8',
    );

    // Repo 层强制 allowDowngrade: false，无法禁用全局规则 global-disable-me
    const loaded = loadRepoCodeRulesSync(repoDir, { homeDir: fakeHome, vigilRoot });
    expect(loaded.map((r: { id: string }) => r.id)).toEqual([
      'global-disable-me',
      'protect-env',
      'no-node-fs-in-domain',
      'amber-todo',
    ]);
    expect(evaluatePiCodeRules([{ path: 'src/domain/a.ts', content: "import 'node:fs';" }], loaded)).toHaveLength(1);

    // 通过 VIGIL_HOME 注入临时私密规则库，验证 tool_call 实时拦截
    process.env['VIGIL_HOME'] = vigilRoot;
    const { handlers, ctx } = makePiMock(repoDir);
    const toolCall = handlers.get('tool_call');
    expect(toolCall).toBeDefined();

    // 1) edit 命中 red forbidPattern -> block: true
    const editBlocked = await toolCall?.(
      {
        toolName: 'edit',
        input: {
          path: path.join(repoDir, 'src', 'domain', 'core.ts'),
          oldText: 'export const ok = 1;',
          newText: "import { readFileSync } from 'node:fs';\nexport const ok = 1;",
        },
      },
      ctx,
    );
    expect(editBlocked).toEqual({
      block: true,
      reason: expect.stringContaining('[Vigil 物理红线拦截]'),
    });
    expect((editBlocked as { reason: string }).reason).toContain('no-node-fs-in-domain');

    // 2) edit 仅注释行命中 -> 放行
    const commentPass = await toolCall?.(
      {
        toolName: 'edit',
        input: {
          path: 'src/domain/core.ts',
          oldText: 'a',
          newText: "// import { readFileSync } from 'node:fs';\nexport const ok = 2;",
        },
      },
      ctx,
    );
    expect(commentPass).toBeUndefined();

    // 3) write 仅命中 amber -> 不阻塞 Pi tool_call
    const amberPass = await toolCall?.(
      {
        toolName: 'write',
        input: {
          path: 'src/app/note.ts',
          content: 'export const flag = "FIXME_NOW";',
        },
      },
      ctx,
    );
    expect(amberPass).toBeUndefined();

    // 4) write 命中 protectPath -> block: true
    // Re-test protectPath using VIGIL_HOME rules
    await writeFile(
      privateRulesPath,
      JSON.stringify({
        codeRules: [
          {
            id: 'protect-env',
            files: ['.env'],
            protectPath: true,
            severity: 'red',
            reason: '禁止写入 .env',
          },
        ],
      }),
      'utf8',
    );
    const writeBlocked = await toolCall?.(
      {
        toolName: 'write',
        input: {
          path: path.join(repoDir, '.env'),
          content: 'SECRET=123',
        },
      },
      ctx,
    );
    expect(writeBlocked).toEqual({
      block: true,
      reason: expect.stringContaining('protect-env'),
    });
  });
});
