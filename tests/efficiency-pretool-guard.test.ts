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
// 1. evaluateEfficiencyPreToolGuard：重复大文件通读已退场
// ============================================================================

describe('evaluateEfficiencyPreToolGuard — 重复大文件通读已退场', () => {
  it('读文件工具始终直接放行（即使传入 deprecated preventRepeatLargeReadEnabled: true），且保留 isSlicedRead 兼容导出', async () => {
    const dir = await makeTempDir();
    const stateDir = path.join(dir, 'guard-state');
    const dbPath = path.join(dir, 'trace.db');
    const bigFile = path.join(dir, 'big.ts');

    await writeFile(bigFile, 'x'.repeat(16 * 1024), 'utf8');

    expect(isSlicedRead({ StartLine: 1, EndLine: 50 })).toBe(true);
    expect(isSlicedRead({ offset: 0, limit: 100 })).toBe(true);
    expect(isSlicedRead({ view_range: [1, 20] })).toBe(true);
    expect(isSlicedRead({ file_path: 'big.ts' })).toBe(false);

    const baseOpts = {
      agent: 'claude-code',
      sessionId: 'sess-read-1',
      cwd: dir,
      guardStateDir: stateDir,
      policyDbPath: dbPath,
      preventRepeatLargeReadEnabled: true,
      preventRunawayCommandEnabled: true,
    };

    for (const toolName of ['read_file', 'read', 'view_file']) {
      for (let i = 0; i < 3; i += 1) {
        expect(
          evaluateEfficiencyPreToolGuard({
            ...baseOpts,
            toolName,
            toolInput: { file_path: 'big.ts' },
            nowMs: 1_000_000 + i * 1000,
          }).decision,
        ).toBe('allow');
      }
    }
  });
});

// ============================================================================
// 2. 失控全量搜索（物理 targetRoots 检测）/ 大文件 cat / 防挂死拦截
// ============================================================================

describe('evaluateEfficiencyPreToolGuard — 慢命令、物理重目录检测与防挂死拦截', () => {
  it('拦停未排除大目录 grep -r / find / 整份大 cat，并放行 rg / 排除大目录 / 缩窄管道', async () => {
    const dir = await makeTempDir();
    await mkdir(path.join(dir, '.git'), { recursive: true });
    await mkdir(path.join(dir, 'src'), { recursive: true });
    await mkdir(path.join(dir, 'macos', 'Sources'), { recursive: true });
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

    // 物理子目录不包含重目录时放行（不误报）
    expect(
      evaluateEfficiencyPreToolGuard({
        ...baseOpts,
        toolName: 'bash',
        toolInput: { command: 'find src -type f' },
      }).decision,
    ).toBe('allow');

    expect(
      evaluateEfficiencyPreToolGuard({
        ...baseOpts,
        toolName: 'bash',
        toolInput: { command: 'grep -rn foo macos/Sources' },
      }).decision,
    ).toBe('allow');

    expect(
      evaluateEfficiencyPreToolGuard({
        ...baseOpts,
        toolName: 'bash',
        toolInput: { command: 'cd src && find . -type f' },
      }).decision,
    ).toBe('allow');

    expect(
      evaluateEfficiencyPreToolGuard({
        ...baseOpts,
        toolName: 'bash',
        toolInput: { command: 'find nonexistent_dir -type f' },
      }).decision,
    ).toBe('allow');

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

  it('拦停常驻 Watch / 流式 tail -f / 裸交互式 REPL（efficiency_interactive_hang），并豁免后台调用与一次性命令', async () => {
    const dir = await makeTempDir();
    const dbPath = path.join(dir, 'trace.db');
    const baseOpts = {
      agent: 'codex',
      sessionId: 'sess-hang',
      cwd: dir,
      policyDbPath: dbPath,
      preventInteractiveHangEnabled: true,
    };

    for (const cmd of ['nodemon server.js', 'npx vitest --watch', 'tail -f app.log', 'python3', 'node']) {
      const res = evaluateEfficiencyPreToolGuard({
        ...baseOpts,
        toolName: 'bash',
        toolInput: { command: cmd },
      });
      expect(res.decision).toBe('deny');
      expect(res.ruleId).toBe('efficiency_interactive_hang');
    }

    // 后台标记与一次性命令放行
    expect(
      evaluateEfficiencyPreToolGuard({
        ...baseOpts,
        toolName: 'bash',
        toolInput: { command: 'nodemon server.js', run_in_background: true },
      }).decision,
    ).toBe('allow');

    expect(
      evaluateEfficiencyPreToolGuard({
        ...baseOpts,
        toolName: 'run_command',
        toolInput: { CommandLine: 'nodemon server.js', IsDaemon: true },
      }).decision,
    ).toBe('allow');

    expect(
      evaluateEfficiencyPreToolGuard({
        ...baseOpts,
        toolName: 'bash',
        toolInput: { command: 'npx vitest run' },
      }).decision,
    ).toBe('allow');

    expect(
      evaluateEfficiencyPreToolGuard({
        ...baseOpts,
        toolName: 'bash',
        toolInput: { command: 'tail -n 100 app.log' },
      }).decision,
    ).toBe('allow');

    expect(
      evaluateEfficiencyPreToolGuard({
        ...baseOpts,
        toolName: 'bash',
        toolInput: { command: 'python3 -c "print(1)"' },
      }).decision,
    ).toBe('allow');

    expect(
      evaluateEfficiencyPreToolGuard({
        ...baseOpts,
        preventInteractiveHangEnabled: false,
        toolName: 'bash',
        toolInput: { command: 'tail -f app.log' },
      }).decision,
    ).toBe('allow');

    const db = new DatabaseSync(dbPath);
    try {
      const rows = db
        .prepare('SELECT agent, rule_id, rule_kind, decision FROM policy_hits')
        .all() as Array<Record<string, unknown>>;
      expect(rows.length).toBeGreaterThanOrEqual(5);
      expect(rows[0]).toMatchObject({
        agent: 'codex',
        rule_id: 'efficiency_interactive_hang',
        rule_kind: 'efficiency_guard',
        decision: 'deny',
      });
    } finally {
      db.close();
    }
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
  it('AGY: HOOK_MATCHER 不含 read_file；拦 run_command 慢命令与挂死命令，不拦 ask_question 与普通命令', async () => {
    expect(AGY_HOOK_MATCHER.toLowerCase()).not.toContain('read_file');

    const dir = await makeTempDir();
    await mkdir(path.join(dir, '.git'), { recursive: true });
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

    // 挂死命令 tail -f 被拦停
    const hangRes = await handleAgyPreToolUse(
      { toolCall: { name: 'run_command', args: { CommandLine: 'tail -f app.log' } } },
      {
        cwd: dir,
        sessionId: 'agy-1',
        policy: emptyPolicy,
        guardStateDir: stateDir,
        preventInteractiveHangEnabled: true,
      },
    );
    expect(hangRes.decision).toBe('deny');
    expect((hangRes as { reason?: string }).reason).toContain('【防挂死护栏】');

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

  it('Claude-compatible Hook: 重复读文件放行，PreToolUse 拦挂死与慢命令，PostToolUseFailure 触发连错刹车，且显式 rules 优先', async () => {
    const dir = await makeTempDir();
    await mkdir(path.join(dir, '.git'), { recursive: true });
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
      preventInteractiveHangEnabled: true,
      sendBeacon: async () => true,
      now: () => clock,
    };

    // 第 1 次 & 第 2 次 Read -> 均放行（重复大文件读已退场）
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
    expect(r2.stdoutJson).toBeUndefined();

    // 挂死命令 tail -f -> deny
    const rHang = await handleClaudeCompatibleHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'claude-s1',
        cwd: dir,
        tool_name: 'Bash',
        tool_input: { command: 'tail -f app.log' },
      },
      deps,
    );
    expect(rHang.stdoutJson?.hookSpecificOutput).toMatchObject({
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

  it('Codex Hook: 重复读文件放行，拦截外壳包裹慢命令、挂死命令与 PostToolUse 连错刹车', async () => {
    const dir = await makeTempDir();
    await mkdir(path.join(dir, '.git'), { recursive: true });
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
      preventInteractiveHangEnabled: true,
      sendBeacon: async () => true,
      now: () => clock,
    };

    // 非壳工具 read_file：第 1 次与第 2 次均放行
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
    expect(c2.stdoutJson).toBeUndefined();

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

    // 挂死命令：['zsh', '-lc', 'npx vitest --watch'] 被拦
    const cHang = await handleCodexHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'codex-s1',
        cwd: dir,
        tool_name: 'shell_command',
        tool_input: { command: ['zsh', '-lc', 'npx vitest --watch'] },
      },
      deps,
    );
    expect(cHang.stdoutJson?.hookSpecificOutput).toMatchObject({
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

  it('Copilot Hook: 重复读文件放行，拦截慢命令、挂死命令与 postToolUse 连错刹车', async () => {
    const dir = await makeTempDir();
    await mkdir(path.join(dir, '.git'), { recursive: true });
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
      preventInteractiveHangEnabled: true,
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
    expect(p2.stdoutJson).toEqual({ permissionDecision: 'allow' });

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

    const pHang = await handleCopilotHook(
      {
        event: 'preToolUse',
        sessionId: 'copilot-s1',
        cwd: dir,
        toolName: 'bash',
        toolArgs: { command: 'tail -f server.log' },
      },
      deps,
    );
    expect(pHang.stdoutJson).toMatchObject({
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
    await mkdir(path.join(dir, '.git'), { recursive: true });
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

    // 1. 重复大文件 read 已退场：连续读取始终放行
    expect(await toolCall({ toolName: 'read', input: { path: 'pi-big.ts' } }, ctx)).toBeUndefined();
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

  it('detectHasHeavyDirInTarget catches nested monorepo heavy dirs within bounded BFS depth', async () => {
    const dir = await makeTempDir('vigil-monorepo-');
    await mkdir(path.join(dir, 'packages', 'app', 'node_modules'), { recursive: true });
    await mkdir(path.join(dir, 'clean-pkg', 'src'), { recursive: true });
    await mkdir(path.join(dir, 'a', 'b', 'c', 'd', 'e', 'node_modules'), { recursive: true });

    const { detectHasHeavyDirInTarget } = await import('../src/app/efficiency-pretool-guard.js');
    expect(detectHasHeavyDirInTarget('packages', dir)).toBe(true);
    expect(detectHasHeavyDirInTarget('clean-pkg', dir)).toBe(false);
    // Beyond max depth (3) should not scan unboundedly
    expect(detectHasHeavyDirInTarget('a', dir)).toBe(false);
  });
});
