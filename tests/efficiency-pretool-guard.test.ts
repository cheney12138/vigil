import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { afterEach, describe, expect, it } from 'vitest';

import type { AgentPulsePolicy } from '@agentpulse/policy';

import {
  HOOK_MATCHER as AGY_HOOK_MATCHER,
  handleAgyPreToolUse,
} from '../src/app/agy-hook.js';
import { handleClaudeCompatibleHook } from '../src/app/claude-hook.js';
import { handleCodexHook } from '../src/app/codex-hook.js';
import { handleCopilotHook } from '../src/app/copilot-hook.js';
import {
  evaluateEfficiencyPreToolGuard,
  isSlicedRead,
  recordEfficiencyToolOutcomeSync,
} from '../src/app/efficiency-pretool-guard.js';
import {
  runUnifiedPostToolPipeline,
  runUnifiedPreToolPipeline,
} from '../src/app/hooks/unified-hook-pipeline.js';
// @ts-expect-error -- JS/untyped Pi extension with @ts-nocheck
import agentPulseBeacon, {
  isPreventRepeatLargeReadEnabledSync as isPiRepeatReadEnabledSync,
  isPreventRunawayCommandEnabledSync as isPiRunawayEnabledSync,
} from '../extensions/pi/agent-pulse-beacon.ts';

const tempDirs: string[] = [];
const prevPolicyDbEnv = process.env.AGENT_PULSE_POLICY_DB_PATH;
const prevGuardConfigEnv = process.env.VIGIL_GUARD_CONFIG_PATH;

async function makeTempDir(prefix = 'vigil-eff-guard-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  if (prevPolicyDbEnv === undefined) delete process.env.AGENT_PULSE_POLICY_DB_PATH;
  else process.env.AGENT_PULSE_POLICY_DB_PATH = prevPolicyDbEnv;

  if (prevGuardConfigEnv === undefined) delete process.env.VIGIL_GUARD_CONFIG_PATH;
  else process.env.VIGIL_GUARD_CONFIG_PATH = prevGuardConfigEnv;

  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

// ============================================================================
// 1. evaluateEfficiencyPreToolGuard：重复大文件通读
// ============================================================================

describe('evaluateEfficiencyPreToolGuard — 重复大文件通读拦截', () => {
  it('拦截短期重复通读大文件，支持 60s 逃生舱、切片读放行、文件改动失效与小文件放行', async () => {
    const dir = await makeTempDir();
    const stateDir = path.join(dir, 'guard-state');
    const dbPath = path.join(dir, 'trace.db');
    const bigFile = path.join(dir, 'big.ts');
    const smallFile = path.join(dir, 'small.ts');

    await writeFile(bigFile, 'x'.repeat(16 * 1024), 'utf8');
    await writeFile(smallFile, 'y'.repeat(1024), 'utf8');

    const baseOpts = {
      agent: 'claude-code',
      sessionId: 'sess-read-1',
      cwd: dir,
      guardStateDir: stateDir,
      policyDbPath: dbPath,
      preventRepeatLargeReadEnabled: true,
      preventRunawayCommandEnabled: true,
    };

    // 第 1 次通读大文件 -> 放行并建账
    expect(
      evaluateEfficiencyPreToolGuard({
        ...baseOpts,
        toolName: 'read_file',
        toolInput: { file_path: 'big.ts' },
        nowMs: 1_000_000,
      }).decision,
    ).toBe('allow');

    // 第 2 次通读同一未修改大文件 -> 拦截并记录 policy_hits
    const second = evaluateEfficiencyPreToolGuard({
      ...baseOpts,
      toolName: 'read_file',
      toolInput: { file_path: 'big.ts' },
      nowMs: 1_010_000,
    });
    expect(second.decision).toBe('deny');
    expect(second.ruleId).toBe('efficiency_repeat_large_read');
    expect(second.reason).toContain('【防浪费护栏】');

    // 切片读（带 StartLine/EndLine、offset/limit、offset=0、view_range 等）必须直接放行
    expect(isSlicedRead({ StartLine: 1, EndLine: 50 })).toBe(true);
    expect(isSlicedRead({ offset: 0, limit: 100 })).toBe(true);
    expect(isSlicedRead({ view_range: [1, 20] })).toBe(true);
    expect(isSlicedRead({ file_path: 'big.ts' })).toBe(false);

    expect(
      evaluateEfficiencyPreToolGuard({
        ...baseOpts,
        toolName: 'read_file',
        toolInput: { file_path: 'big.ts', StartLine: 1, EndLine: 80 },
        nowMs: 1_011_000,
      }).decision,
    ).toBe('allow');
    expect(
      evaluateEfficiencyPreToolGuard({
        ...baseOpts,
        toolName: 'read',
        toolInput: { file_path: 'big.ts', offset: 0, limit: 50 },
        nowMs: 1_012_000,
      }).decision,
    ).toBe('allow');

    // 第 3 次（60s 逃生舱内）再次全文重读 -> 放行
    expect(
      evaluateEfficiencyPreToolGuard({
        ...baseOpts,
        toolName: 'read_file',
        toolInput: { file_path: 'big.ts' },
        nowMs: 1_020_000,
      }).decision,
    ).toBe('allow');

    // 再次重复通读先拦截，然后修改文件内容/mtime -> 立即放行
    expect(
      evaluateEfficiencyPreToolGuard({
        ...baseOpts,
        toolName: 'read_file',
        toolInput: { file_path: 'big.ts' },
        nowMs: 1_025_000,
      }).decision,
    ).toBe('deny');

    await writeFile(bigFile, 'x'.repeat(16 * 1024 + 128), 'utf8');
    const newTime = new Date(Date.now() + 5000);
    await utimes(bigFile, newTime, newTime);

    expect(
      evaluateEfficiencyPreToolGuard({
        ...baseOpts,
        toolName: 'read_file',
        toolInput: { file_path: 'big.ts' },
        nowMs: 1_030_000,
      }).decision,
    ).toBe('allow');

    // 小文件连续全文读取始终放行
    expect(
      evaluateEfficiencyPreToolGuard({
        ...baseOpts,
        toolName: 'read_file',
        toolInput: { file_path: 'small.ts' },
        nowMs: 1_031_000,
      }).decision,
    ).toBe('allow');
    expect(
      evaluateEfficiencyPreToolGuard({
        ...baseOpts,
        toolName: 'read_file',
        toolInput: { file_path: 'small.ts' },
        nowMs: 1_032_000,
      }).decision,
    ).toBe('allow');

    // 验证 policy_hits 落库
    const db = new DatabaseSync(dbPath);
    try {
      const rows = db
        .prepare('SELECT agent, rule_id, rule_kind, decision, tool_name FROM policy_hits')
        .all() as Array<Record<string, unknown>>;
      expect(rows.length).toBeGreaterThanOrEqual(2);
      expect(rows[0]).toMatchObject({
        agent: 'claude-code',
        rule_id: 'efficiency_repeat_large_read',
        rule_kind: 'efficiency_guard',
        decision: 'deny',
        tool_name: 'read_file',
      });
    } finally {
      db.close();
    }
  });

  it('账本文件损坏或超过 4 小时时 fail-open 自动重建', async () => {
    const dir = await makeTempDir();
    const stateDir = path.join(dir, 'guard-state');
    const bigFile = path.join(dir, 'big.log');
    await writeFile(bigFile, 'z'.repeat(16 * 1024), 'utf8');

    const baseOpts = {
      agent: 'codex',
      sessionId: 'sess-corrupt',
      cwd: dir,
      guardStateDir: stateDir,
      preventRepeatLargeReadEnabled: true,
      preventRunawayCommandEnabled: true,
    };

    expect(
      evaluateEfficiencyPreToolGuard({
        ...baseOpts,
        toolName: 'read_file',
        toolInput: { file_path: 'big.log' },
        nowMs: 1_000_000,
      }).decision,
    ).toBe('allow');

    // 超过 4 小时后重新读取应视为新会话窗口放行
    expect(
      evaluateEfficiencyPreToolGuard({
        ...baseOpts,
        toolName: 'read_file',
        toolInput: { file_path: 'big.log' },
        nowMs: 1_000_000 + 4 * 60 * 60 * 1000 + 1000,
      }).decision,
    ).toBe('allow');
  });
});

// ============================================================================
// 2. 失控全量搜索 / 大文件 cat 与安全命令放行
// ============================================================================

describe('evaluateEfficiencyPreToolGuard — 慢命令与大文件 cat 拦截', () => {
  it('拦停未排除大目录 grep -r / find / 整份大 cat，并放行 rg / 排除大目录 / 缩窄管道', async () => {
    const dir = await makeTempDir();
    await mkdir(path.join(dir, '.git'), { recursive: true });
    const bigLog = path.join(dir, 'big.log');
    await writeFile(bigLog, 'line\n'.repeat(16 * 1024), 'utf8'); // > 64 KB

    const baseOpts = {
      agent: 'claude-code',
      sessionId: 'sess-runaway',
      cwd: dir,
      guardStateDir: path.join(dir, 'state'),
      preventRunawayCommandEnabled: true,
    };

    const grepRes = evaluateEfficiencyPreToolGuard({
      ...baseOpts,
      toolName: 'bash',
      toolInput: { command: 'grep -r foo .' },
    });
    expect(grepRes.decision).toBe('deny');
    expect(grepRes.ruleId).toBe('efficiency_runaway_search');

    const findRes = evaluateEfficiencyPreToolGuard({
      ...baseOpts,
      toolName: 'bash',
      toolInput: { command: 'find . -name "*.ts"' },
    });
    expect(findRes.decision).toBe('deny');
    expect(findRes.ruleId).toBe('efficiency_runaway_search');

    const catRes = evaluateEfficiencyPreToolGuard({
      ...baseOpts,
      toolName: 'bash',
      toolInput: { command: 'cat big.log' },
    });
    expect(catRes.decision).toBe('deny');
    expect(catRes.ruleId).toBe('efficiency_runaway_search');

    // 安全命令必须放行
    expect(
      evaluateEfficiencyPreToolGuard({
        ...baseOpts,
        toolName: 'bash',
        toolInput: { command: 'rg foo' },
      }).decision,
    ).toBe('allow');

    expect(
      evaluateEfficiencyPreToolGuard({
        ...baseOpts,
        toolName: 'bash',
        toolInput: { command: 'grep -rn --exclude-dir=.git --exclude-dir=node_modules foo .' },
      }).decision,
    ).toBe('allow');

    expect(
      evaluateEfficiencyPreToolGuard({
        ...baseOpts,
        toolName: 'bash',
        toolInput: { command: 'cat big.log | head -n 50' },
      }).decision,
    ).toBe('allow');
  });
});

// ============================================================================
// 3. 慢命令收敛与重复报错统一收口至 shadow_loop_breaker
// ============================================================================

describe('evaluateEfficiencyPreToolGuard — 重复报错统一收口至 shadow_loop_breaker', () => {
  it('evaluateEfficiencyPreToolGuard 不再拦截重复报错（收敛为纯慢搜索/大文件），由 unified pipeline 的 shadow_loop_breaker 统一拦截并提供逃生舱与改码重置', async () => {
    const dir = await makeTempDir();
    const stateDir = path.join(dir, 'state');
    const homeDir = path.join(dir, 'home');
    const dbPath = path.join(dir, 'trace.db');
    const emptyPolicy: AgentPulsePolicy = { version: 1, commandGuards: [], codeRules: [] };

    const effOpts = {
      agent: 'claude-code',
      sessionId: 'sess-loop-eff-noop',
      cwd: dir,
      guardStateDir: stateDir,
      preventRunawayCommandEnabled: true,
    };

    // evaluateEfficiencyPreToolGuard 本身不再记录或拦截 errorLoop
    recordEfficiencyToolOutcomeSync({
      ...effOpts,
      toolName: 'bash',
      toolInput: { command: 'npm test' },
      isError: true,
      nowMs: 2_000_000,
    });
    recordEfficiencyToolOutcomeSync({
      ...effOpts,
      toolName: 'bash',
      toolInput: { command: 'npm test' },
      isError: true,
      nowMs: 2_005_000,
    });
    expect(
      evaluateEfficiencyPreToolGuard({
        ...effOpts,
        toolName: 'bash',
        toolInput: { command: 'npm test' },
        nowMs: 2_010_000,
      }).decision,
    ).toBe('allow');

    // 通过 unified pipeline 由 shadow_loop_breaker 统一执行未改代码 2 次后拦停第 3 次 + 逃生舱放行第 4 次
    const pipelineOpts = {
      agent: 'claude-code',
      sessionId: 'sess-loop-unified',
      cwd: dir,
      homeDir,
      guardStateDir: stateDir,
      dbPath,
      policy: emptyPolicy,
      dangerousCommandGuardEnabled: false,
      preventRepeatLargeReadEnabled: false,
      preventRunawayCommandEnabled: true,
    };

    for (let i = 0; i < 2; i += 1) {
      runUnifiedPostToolPipeline({
        ...pipelineOpts,
        toolName: 'bash',
        toolInput: { command: 'npm test' },
        isError: true,
        nowMs: 2_000_000 + i * 5000,
      });
    }

    const third = runUnifiedPreToolPipeline({
      ...pipelineOpts,
      toolName: 'bash',
      toolInput: { command: 'npm test' },
      command: 'npm test',
      nowMs: 2_010_000,
    });
    expect(third.decision).toBe('deny');
    expect(third.denyRuleId).toBe('shadow_loop_breaker');

    // 第 4 次逃生舱放行
    const fourth = runUnifiedPreToolPipeline({
      ...pipelineOpts,
      toolName: 'bash',
      toolInput: { command: 'npm test' },
      command: 'npm test',
      nowMs: 2_015_000,
    });
    expect(fourth.decision).toBe('allow');

    // 重新连错 2 次后修改文件，未改代码计数被重置，后续执行放行
    runUnifiedPostToolPipeline({
      ...pipelineOpts,
      toolName: 'bash',
      toolInput: { command: 'npm run check' },
      isError: true,
      nowMs: 2_020_000,
    });
    runUnifiedPostToolPipeline({
      ...pipelineOpts,
      toolName: 'bash',
      toolInput: { command: 'npm run check' },
      isError: true,
      nowMs: 2_025_000,
    });
    runUnifiedPostToolPipeline({
      ...pipelineOpts,
      toolName: 'edit_file',
      toolInput: { file_path: 'src/a.ts', old_string: 'a', new_string: 'b' },
      isError: false,
      nowMs: 2_026_000,
    });
    expect(
      runUnifiedPreToolPipeline({
        ...pipelineOpts,
        toolName: 'bash',
        toolInput: { command: 'npm run check' },
        command: 'npm run check',
        nowMs: 2_027_000,
      }).decision,
    ).toBe('allow');
  });
});

// ============================================================================
// 4. 跨 Hook 集成：AGY / Claude / Codex / Copilot
// ============================================================================

describe('跨 Hook 防浪费集成与零回归验证', () => {
  it('AGY: HOOK_MATCHER 不含 read_file；只拦 run_command 慢命令，不拦 ask_question 与普通命令', async () => {
    expect(AGY_HOOK_MATCHER.toLowerCase()).not.toContain('read_file');

    const dir = await makeTempDir();
    const stateDir = path.join(dir, 'agy-state');
    const emptyPolicy: AgentPulsePolicy = { version: 1, commandGuards: [], codeRules: [] };

    // read_file 永远退让给 AGY 原生
    const readRes = await handleAgyPreToolUse(
      { toolCall: { name: 'read_file', args: { AbsolutePath: path.join(dir, 'x.ts') } } },
      { cwd: dir, policy: emptyPolicy, guardStateDir: stateDir, preventRunawayCommandEnabled: true },
    );
    expect(readRes).toEqual({ decision: 'ask' });

    // 慢命令 grep -r 被拦停
    const runawayRes = await handleAgyPreToolUse(
      { toolCall: { name: 'run_command', args: { CommandLine: 'grep -r secret .' } } },
      {
        cwd: dir,
        sessionId: 'agy-1',
        policy: emptyPolicy,
        guardStateDir: stateDir,
        preventRunawayCommandEnabled: true,
      },
    );
    expect(runawayRes.decision).toBe('deny');
    expect((runawayRes as { reason?: string }).reason).toContain('【防浪费护栏】');

    // 普通命令仍返回 ask
    const safeRes = await handleAgyPreToolUse(
      { toolCall: { name: 'run_command', args: { CommandLine: 'rg secret .' } } },
      {
        cwd: dir,
        sessionId: 'agy-1',
        policy: emptyPolicy,
        guardStateDir: stateDir,
        preventRunawayCommandEnabled: true,
      },
    );
    expect(safeRes).toEqual({ decision: 'ask' });

    // 未开启开关（默认测试隔离）不拦截
    const disabledRes = await handleAgyPreToolUse(
      { toolCall: { name: 'run_command', args: { CommandLine: 'grep -r secret .' } } },
      { cwd: dir, sessionId: 'agy-2', policy: emptyPolicy, guardStateDir: stateDir },
    );
    expect(disabledRes).toEqual({ decision: 'ask' });
  });

  it('Claude-compatible Hook: PreToolUse 拦重复大文件读与慢命令，PostToolUseFailure 触发连错刹车，且显式 rules 优先', async () => {
    const dir = await makeTempDir();
    const stateDir = path.join(dir, 'claude-state');
    const bigFile = path.join(dir, 'big.ts');
    await writeFile(bigFile, 'a'.repeat(16 * 1024), 'utf8');

    const emptyPolicy: AgentPulsePolicy = { version: 1, commandGuards: [], codeRules: [] };
    let clock = 3_000_000;
    const deps = {
      policy: emptyPolicy,
      guardStateDir: stateDir,
      preventRepeatLargeReadEnabled: true,
      preventRunawayCommandEnabled: true,
      sendBeacon: async () => true,
      now: () => clock,
    };

    // 第 1 次 Read -> 放行
    const r1 = await handleClaudeCompatibleHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'claude-s1',
        cwd: dir,
        tool_name: 'Read',
        tool_input: { file_path: 'big.ts' },
      },
      deps,
    );
    expect(r1.stdoutJson).toBeUndefined();

    // 第 2 次 Read -> deny
    clock += 5_000;
    const r2 = await handleClaudeCompatibleHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'claude-s1',
        cwd: dir,
        tool_name: 'Read',
        tool_input: { file_path: 'big.ts' },
      },
      deps,
    );
    expect(r2.stdoutJson?.hookSpecificOutput).toMatchObject({
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
    });

    // PostToolUseFailure x2 -> 第 3 次 Bash 被刹车
    for (let i = 0; i < 2; i += 1) {
      clock += 2_000;
      await handleClaudeCompatibleHook(
        {
          hook_event_name: 'PostToolUseFailure',
          session_id: 'claude-s1',
          cwd: dir,
          tool_name: 'Bash',
          tool_input: { command: 'npm test' },
        },
        deps,
      );
    }
    clock += 2_000;
    const loopRes = await handleClaudeCompatibleHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'claude-s1',
        cwd: dir,
        tool_name: 'Bash',
        tool_input: { command: 'npm test' },
      },
      deps,
    );
    expect(loopRes.stdoutJson?.hookSpecificOutput).toMatchObject({
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
    });

    // 显式 rules.json commandGuards 优先（比如用户显式允许或由 confirm 灵动岛接管）
    const explicitPolicy: AgentPulsePolicy = {
      version: 1,
      commandGuards: [
        {
          id: 'explicit-grep-deny',
          pattern: 'grep -r',
          action: 'deny',
          reason: '仓库自定义禁止 grep',
        },
      ],
      codeRules: [],
    };
    const explicitRes = await handleClaudeCompatibleHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'claude-s1',
        cwd: dir,
        tool_name: 'Bash',
        tool_input: { command: 'grep -r foo .' },
      },
      { ...deps, policy: explicitPolicy },
    );
    expect(
      (explicitRes.stdoutJson?.hookSpecificOutput as { permissionDecisionReason?: string })
        ?.permissionDecisionReason,
    ).toContain('仓库自定义禁止 grep');
  });

  it('Codex Hook: 拦截重复大文件读、外壳包裹慢命令与 PostToolUse 连错刹车', async () => {
    const dir = await makeTempDir();
    const stateDir = path.join(dir, 'codex-state');
    const bigFile = path.join(dir, 'large.txt');
    await writeFile(bigFile, 'b'.repeat(16 * 1024), 'utf8');

    const emptyPolicy: AgentPulsePolicy = { version: 1, commandGuards: [], codeRules: [] };
    let clock = 4_000_000;
    const deps = {
      codexRoot: dir,
      policy: emptyPolicy,
      guardStateDir: stateDir,
      preventRepeatLargeReadEnabled: true,
      preventRunawayCommandEnabled: true,
      sendBeacon: async () => true,
      now: () => clock,
    };

    // 非壳工具 read_file：第 1 次放行，第 2 次拦截
    const c1 = await handleCodexHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'codex-s1',
        cwd: dir,
        tool_name: 'read_file',
        tool_input: { file_path: 'large.txt' },
      },
      deps,
    );
    expect(c1.stdoutJson).toBeUndefined();

    clock += 3_000;
    const c2 = await handleCodexHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'codex-s1',
        cwd: dir,
        tool_name: 'read_file',
        tool_input: { file_path: 'large.txt' },
      },
      deps,
    );
    expect(c2.stdoutJson?.hookSpecificOutput).toMatchObject({
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
    });

    // 壳命令数组解包：['zsh', '-lc', 'grep -r token .'] 被拦
    const cRunaway = await handleCodexHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'codex-s1',
        cwd: dir,
        tool_name: 'shell_command',
        tool_input: { command: ['zsh', '-lc', 'grep -r token .'] },
      },
      deps,
    );
    expect(cRunaway.stdoutJson?.hookSpecificOutput).toMatchObject({
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
    });

    // PostToolUse is_error: true 连错 2 次 -> 第 3 次被刹车
    for (let i = 0; i < 2; i += 1) {
      clock += 2_000;
      await handleCodexHook(
        {
          hook_event_name: 'PostToolUse',
          session_id: 'codex-s1',
          cwd: dir,
          tool_name: 'shell_command',
          tool_input: { command: ['zsh', '-lc', 'cargo test'] },
          is_error: true,
        },
        deps,
      );
    }
    clock += 2_000;
    const cLoop = await handleCodexHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'codex-s1',
        cwd: dir,
        tool_name: 'shell_command',
        tool_input: { command: ['zsh', '-lc', 'cargo test'] },
      },
      deps,
    );
    expect(cLoop.stdoutJson?.hookSpecificOutput).toMatchObject({
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
    });
  });

  it('Copilot Hook: 拦截重复大文件读、慢命令与 postToolUse 连错刹车', async () => {
    const dir = await makeTempDir();
    const stateDir = path.join(dir, 'copilot-state');
    const bigFile = path.join(dir, 'data.json');
    await writeFile(bigFile, 'c'.repeat(16 * 1024), 'utf8');

    const emptyPolicy: AgentPulsePolicy = { version: 1, commandGuards: [], codeRules: [] };
    let clock = 1_765_005_000_000;
    const deps = {
      policy: emptyPolicy,
      guardStateDir: stateDir,
      preventRepeatLargeReadEnabled: true,
      preventRunawayCommandEnabled: true,
      sendBeacon: async () => true,
      now: () => clock,
    };

    const p1 = await handleCopilotHook(
      {
        event: 'preToolUse',
        sessionId: 'copilot-s1',
        cwd: dir,
        toolName: 'read_file',
        toolArgs: { path: 'data.json' },
      },
      deps,
    );
    expect(p1.stdoutJson).toEqual({ permissionDecision: 'allow' });

    clock += 3_000;
    const p2 = await handleCopilotHook(
      {
        event: 'preToolUse',
        sessionId: 'copilot-s1',
        cwd: dir,
        toolName: 'read_file',
        toolArgs: { path: 'data.json' },
      },
      deps,
    );
    expect(p2.stdoutJson).toMatchObject({
      permissionDecision: 'deny',
    });
    expect(p2.stdoutJson?.permissionDecisionReason).toContain('【防浪费护栏】');

    const pRunaway = await handleCopilotHook(
      {
        event: 'preToolUse',
        sessionId: 'copilot-s1',
        cwd: dir,
        toolName: 'bash',
        toolArgs: { command: 'grep -r password .' },
      },
      deps,
    );
    expect(pRunaway.stdoutJson).toMatchObject({
      permissionDecision: 'deny',
    });

    for (let i = 0; i < 2; i += 1) {
      clock += 2_000;
      await handleCopilotHook(
        {
          event: 'postToolUse',
          sessionId: 'copilot-s1',
          cwd: dir,
          toolName: 'bash',
          toolArgs: { command: 'vitest run' },
          toolResult: { resultType: 'failure' },
          ts: clock,
        },
        deps,
      );
    }
    clock += 2_000;
    const pLoop = await handleCopilotHook(
      {
        event: 'preToolUse',
        sessionId: 'copilot-s1',
        cwd: dir,
        toolName: 'bash',
        toolArgs: { command: 'vitest run' },
      },
      deps,
    );
    expect(pLoop.stdoutJson).toMatchObject({
      permissionDecision: 'deny',
    });
  });
});

// ============================================================================
// 5. Pi Beacon (extensions/pi/agent-pulse-beacon.ts) 自包含拦截与开关隔离
// ============================================================================

describe('Pi Beacon — 自包含防浪费护栏与开关隔离', () => {
  it('VITEST 无显式路径时开关默认返回 false，且 tool_call 零拦截', async () => {
    expect(isPiRepeatReadEnabledSync()).toBe(false);
    expect(isPiRunawayEnabledSync()).toBe(false);

    const dir = await makeTempDir();
    const bigFile = path.join(dir, 'big.ts');
    await writeFile(bigFile, 'p'.repeat(16 * 1024), 'utf8');

    const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<unknown>>();
    agentPulseBeacon({
      on: (name: string, fn: (event: unknown, ctx: unknown) => Promise<unknown>) =>
        handlers.set(name, fn),
      registerTool: () => undefined,
    });
    const ctx = {
      sessionManager: {
        getSessionId: () => 'pi-off-1',
        getSessionFile: () => '/tmp/pi-off-1.jsonl',
        getCwd: () => dir,
      },
    };
    const toolCall = handlers.get('tool_call')!;

    expect(await toolCall({ toolName: 'read', input: { path: 'big.ts' } }, ctx)).toBeUndefined();
    expect(await toolCall({ toolName: 'read', input: { path: 'big.ts' } }, ctx)).toBeUndefined();
    expect(
      await toolCall({ toolName: 'bash', input: { command: 'grep -r foo .' } }, ctx),
    ).toBeUndefined();
  });

  it('开启防浪费开关后拦截重复大文件 read、未排除 grep -r 与连错 2 次后的第 3 次 bash，并在关闭时放行', async () => {
    const dir = await makeTempDir();
    const guardConfigPath = path.join(dir, 'guard-config.json');
    const dbPath = path.join(dir, 'trace.db');
    const bigFile = path.join(dir, 'pi-big.ts');
    await writeFile(bigFile, 'q'.repeat(16 * 1024), 'utf8');
    await writeFile(
      guardConfigPath,
      JSON.stringify({
        preventRepeatLargeReadEnabled: true,
        preventRunawayCommandEnabled: true,
      }),
      'utf8',
    );
    process.env.AGENT_PULSE_POLICY_DB_PATH = dbPath;

    let clock = 6_000_000;
    const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<unknown>>();
    agentPulseBeacon(
      {
        on: (name: string, fn: (event: unknown, ctx: unknown) => Promise<unknown>) =>
          handlers.set(name, fn),
        registerTool: () => undefined,
      },
      { guardConfigPath, now: () => clock },
    );

    const ctx = {
      sessionManager: {
        getSessionId: () => 'pi-on-1',
        getSessionFile: () => '/tmp/pi-on-1.jsonl',
        getCwd: () => dir,
      },
    };
    const toolCall = handlers.get('tool_call')!;
    const toolExecStart = handlers.get('tool_execution_start')!;
    const toolExecEnd = handlers.get('tool_execution_end')!;

    // 1. 重复大文件 read：第 1 次放行，第 2 次 block，带 offset/limit 放行，第 3 次逃生舱放行
    expect(await toolCall({ toolName: 'read', input: { path: 'pi-big.ts' } }, ctx)).toBeUndefined();
    clock += 5_000;
    const readBlocked = (await toolCall(
      { toolName: 'read', input: { path: 'pi-big.ts' } },
      ctx,
    )) as { block?: boolean; reason?: string } | undefined;
    expect(readBlocked?.block).toBe(true);
    expect(readBlocked?.reason).toContain('【防浪费护栏】');

    expect(
      await toolCall({ toolName: 'read', input: { path: 'pi-big.ts', offset: 1, limit: 40 } }, ctx),
    ).toBeUndefined();
    clock += 5_000;
    expect(await toolCall({ toolName: 'read', input: { path: 'pi-big.ts' } }, ctx)).toBeUndefined();

    // 2. 未排除 grep -r -> block: true；rg -> 放行
    const grepBlocked = (await toolCall(
      { toolName: 'bash', input: { command: 'grep -r secret .' } },
      ctx,
    )) as { block?: boolean; reason?: string } | undefined;
    expect(grepBlocked?.block).toBe(true);
    expect(grepBlocked?.reason).toContain('【防浪费护栏】');
    expect(
      await toolCall({ toolName: 'bash', input: { command: 'rg secret .' } }, ctx),
    ).toBeUndefined();

    // 3. tool_execution_end 连错 2 次 -> 第 3 次 bash 被拦 -> 第 4 次逃生舱放行
    for (let i = 0; i < 2; i += 1) {
      clock += 2_000;
      const callId = `bash-fail-${i}`;
      await toolExecStart({ toolName: 'bash', toolCallId: callId, args: { command: 'npm test' } }, ctx);
      await toolCall({ toolName: 'bash', toolCallId: callId, input: { command: 'npm test' } }, ctx);
      await toolExecEnd({ toolName: 'bash', toolCallId: callId, isError: true }, ctx);
    }
    clock += 2_000;
    const loopBlocked = (await toolCall(
      { toolName: 'bash', toolCallId: 'bash-fail-3', input: { command: 'npm test' } },
      ctx,
    )) as { block?: boolean; reason?: string } | undefined;
    expect(loopBlocked?.block).toBe(true);
    expect(loopBlocked?.reason).toContain('【防浪费护栏】');

    clock += 2_000;
    expect(
      await toolCall(
        { toolName: 'bash', toolCallId: 'bash-escape-4', input: { command: 'npm test' } },
        ctx,
      ),
    ).toBeUndefined();

    // 4. 验证 policy_hits 落库 ruleKind = efficiency_guard
    const db = new DatabaseSync(dbPath);
    try {
      const rows = db
        .prepare('SELECT agent, rule_id, rule_kind, decision FROM policy_hits ORDER BY rowid ASC')
        .all() as Array<Record<string, unknown>>;
      expect(rows.map((r) => r.rule_id)).toEqual([
        'efficiency_repeat_large_read',
        'efficiency_runaway_search',
        'efficiency_error_loop_brake',
      ]);
      expect(rows.every((r) => r.rule_kind === 'efficiency_guard' && r.agent === 'pi')).toBe(true);
    } finally {
      db.close();
    }

    // 5. 开关关闭后同一命令不再拦截
    await writeFile(
      guardConfigPath,
      JSON.stringify({
        preventRepeatLargeReadEnabled: false,
        preventRunawayCommandEnabled: false,
      }),
      'utf8',
    );
    expect(
      await toolCall({ toolName: 'bash', input: { command: 'grep -r secret .' } }, ctx),
    ).toBeUndefined();
  });
});
