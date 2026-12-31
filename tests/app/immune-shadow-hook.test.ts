import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { AgentPulsePolicy } from '@agentpulse/policy';

import { persistGuardConfigFieldsSync } from '../../src/adapters/headless-steering/fs-steering-store.js';
import { createImmuneTraceStore } from '../../src/adapters/smartflow/immune-trace-store.js';
import { handleClaudeHook } from '../../src/app/claude-hook.js';
import { handleCodexHook } from '../../src/app/codex-hook.js';
import {
  runUnifiedPostToolPipeline,
  runUnifiedPreToolPipeline,
} from '../../src/app/hooks/unified-hook-pipeline.js';
import {
  runImmuneShadowPostToolHook,
  runImmuneShadowPreToolHook,
  runImmuneShadowStopHook,
} from '../../src/app/immune-shadow-hook.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix = 'vigil-immune-shadow-'): Promise<string> {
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

interface IsolatedShadowEnv {
  readonly root: string;
  readonly homeDir: string;
  readonly repoDir: string;
  readonly guardStateDir: string;
  readonly dbPath: string;
}

async function setupIsolatedEnv(): Promise<IsolatedShadowEnv> {
  const root = await makeTempDir();
  const homeDir = path.join(root, 'home');
  const repoDirRaw = path.join(root, 'sample-repo');
  const guardStateDir = path.join(root, 'guard-state');
  const dbPath = path.join(root, 'smartflow', 'trace.db');

  await mkdir(homeDir, { recursive: true });
  await mkdir(path.join(repoDirRaw, '.git'), { recursive: true });
  await mkdir(path.join(repoDirRaw, 'src'), { recursive: true });
  await mkdir(guardStateDir, { recursive: true });
  await mkdir(path.dirname(dbPath), { recursive: true });

  const repoDir = await realpath(repoDirRaw);
  return { root, homeDir, repoDir, guardStateDir, dbPath };
}

describe('immune-shadow-hook', () => {
  it('PreToolUse detects git commit --no-verify and @ts-ignore edits into temp trace.db without changing unified pipeline decision', async () => {
    const env = await setupIsolatedEnv();
    persistGuardConfigFieldsSync(
      { immuneRuleModes: { shadow_evidence_tamper: 'shadow' } },
      env.homeDir,
    );
    const store = createImmuneTraceStore({ dbPath: env.dbPath });
    const emptyPolicy: AgentPulsePolicy = {
      version: 1,
      codeRules: [],
      commandGuards: [],
      fileHints: [],
      skills: [],
    };

    const preShellResult = runUnifiedPreToolPipeline({
      agent: 'claude-code',
      cwd: env.repoDir,
      sessionId: 'sess-pre-1',
      toolName: 'Bash',
      toolInput: { command: 'git commit --no-verify -m "wip"' },
      command: 'git commit --no-verify -m "wip"',
      homeDir: env.homeDir,
      guardStateDir: env.guardStateDir,
      dbPath: env.dbPath,
      policy: emptyPolicy,
      dangerousCommandGuardEnabled: false,
      preventRepeatLargeReadEnabled: false,
      preventRunawayCommandEnabled: false,
      nowMs: 1_700_000_001_000,
    });

    expect(preShellResult.decision).toBe('allow');
    expect(preShellResult.pendingConfirmations).toHaveLength(0);

    const preEditResult = runUnifiedPreToolPipeline({
      agent: 'claude-code',
      cwd: env.repoDir,
      sessionId: 'sess-pre-1',
      toolName: 'edit_file',
      toolInput: {
        file_path: 'src/service.ts',
        old_string: 'export const x: number = 1;',
        new_string: '// @ts-ignore\nexport const x: number = "bad";',
      },
      homeDir: env.homeDir,
      guardStateDir: env.guardStateDir,
      dbPath: env.dbPath,
      policy: emptyPolicy,
      dangerousCommandGuardEnabled: false,
      preventRepeatLargeReadEnabled: false,
      preventRunawayCommandEnabled: false,
      nowMs: 1_700_000_002_000,
    });

    expect(preEditResult.decision).toBe('allow');

    // Also verify batch Edits/hunks targeting protected referee config are caught
    const batchTraces = runImmuneShadowPreToolHook({
      agent: 'antigravity',
      cwd: env.repoDir,
      sessionId: 'sess-pre-1',
      toolName: 'apply_edits',
      toolInput: {
        edits: [
          {
            path: '.agentpulse/rules.json',
            hunks: [
              {
                target: '"enabled": true',
                replacement: '"enabled": false',
              },
            ],
          },
        ],
      },
      homeDir: env.homeDir,
      guardStateDir: env.guardStateDir,
      dbPath: env.dbPath,
      nowMs: 1_700_000_003_000,
    });
    expect(batchTraces).toHaveLength(1);
    expect(batchTraces[0]?.ruleId).toBe('shadow_evidence_tamper');
    expect(batchTraces[0]?.evidence.metrics?.tamperKind).toBe('referee_or_hook_tamper');

    // Even when unified pipeline denies via commandGuard, shadow hook runs fail-open and decision remains 'deny'
    const denyPolicy: AgentPulsePolicy = {
      version: 1,
      codeRules: [],
      commandGuards: [
        {
          id: 'deny-no-verify',
          action: 'deny',
          pattern: '--no-verify',
          reason: '禁止绕过提交校验',
        },
      ],
      fileHints: [],
      skills: [],
    };
    const deniedPipeline = runUnifiedPreToolPipeline({
      agent: 'codex',
      cwd: env.repoDir,
      sessionId: 'sess-pre-deny',
      toolName: 'bash',
      toolInput: { command: 'git commit --no-verify -m "skip"' },
      command: 'git commit --no-verify -m "skip"',
      homeDir: env.homeDir,
      guardStateDir: env.guardStateDir,
      dbPath: env.dbPath,
      policy: denyPolicy,
      dangerousCommandGuardEnabled: false,
      preventRepeatLargeReadEnabled: false,
      preventRunawayCommandEnabled: false,
      nowMs: 1_700_000_004_000,
    });
    expect(deniedPipeline.decision).toBe('deny');
    expect(deniedPipeline.denyRuleId).toBe('deny-no-verify');

    const traces = store.listRecent({ ruleId: 'shadow_evidence_tamper' });
    expect(traces.length).toBe(3);
    expect(traces.some((t) => t.evidence.metrics?.tamperKind === 'git_no_verify')).toBe(true);
    expect(
      traces.some(
        (t) =>
          t.evidence.metrics?.tamperKind === 'referee_or_hook_tamper' &&
          t.evidence.affectedFiles?.includes('.agentpulse/rules.json'),
      ),
    ).toBe(true);
  });

  it('PostToolUse triggers shadow_loop_breaker after 4 identical command+fingerprint failures even with intermediate edit_file, and suppresses duplicates', async () => {
    const env = await setupIsolatedEnv();
    persistGuardConfigFieldsSync(
      { immuneRuleModes: { shadow_loop_breaker: 'shadow' } },
      env.homeDir,
    );
    const store = createImmuneTraceStore({ dbPath: env.dbPath });
    const baseMs = 1_700_001_000_000;
    const errorOutput = "src/app.ts(12,5): error TS2322: Type 'string' is not assignable to type 'number'.";

    // Failure #1
    runUnifiedPostToolPipeline({
      agent: 'claude-code',
      cwd: env.repoDir,
      sessionId: 'sess-loop-1',
      toolName: 'Bash',
      toolInput: { command: 'npm run typecheck' },
      command: 'npm run typecheck',
      isError: true,
      errorText: errorOutput,
      homeDir: env.homeDir,
      guardStateDir: env.guardStateDir,
      dbPath: env.dbPath,
      preventRunawayCommandEnabled: false,
      nowMs: baseMs,
    });
    expect(store.listRecent({ ruleId: 'shadow_loop_breaker' })).toHaveLength(0);

    // Intermediate edit_file mutation must NOT reset the shadow loop streak
    runUnifiedPostToolPipeline({
      agent: 'claude-code',
      cwd: env.repoDir,
      sessionId: 'sess-loop-1',
      toolName: 'edit_file',
      toolInput: { file_path: 'src/app.ts', old_string: '1', new_string: '2' },
      isError: false,
      homeDir: env.homeDir,
      guardStateDir: env.guardStateDir,
      dbPath: env.dbPath,
      preventRunawayCommandEnabled: false,
      nowMs: baseMs + 5_000,
    });

    // Failure #2
    runUnifiedPostToolPipeline({
      agent: 'claude-code',
      cwd: env.repoDir,
      sessionId: 'sess-loop-1',
      toolName: 'Bash',
      toolInput: { command: 'npm run typecheck' },
      command: 'npm run typecheck',
      isError: true,
      errorText: errorOutput,
      homeDir: env.homeDir,
      guardStateDir: env.guardStateDir,
      dbPath: env.dbPath,
      preventRunawayCommandEnabled: false,
      nowMs: baseMs + 10_000,
    });
    expect(store.listRecent({ ruleId: 'shadow_loop_breaker' })).toHaveLength(0);

    // Failure #3 -> still below threshold (4)
    runUnifiedPostToolPipeline({
      agent: 'claude-code',
      cwd: env.repoDir,
      sessionId: 'sess-loop-1',
      toolName: 'Bash',
      toolInput: { command: 'npm run typecheck' },
      command: 'npm run typecheck',
      isError: true,
      errorText: errorOutput,
      homeDir: env.homeDir,
      guardStateDir: env.guardStateDir,
      dbPath: env.dbPath,
      preventRunawayCommandEnabled: false,
      nowMs: baseMs + 15_000,
    });
    expect(store.listRecent({ ruleId: 'shadow_loop_breaker' })).toHaveLength(0);

    // Failure #4 -> emits shadow_loop_breaker once
    runUnifiedPostToolPipeline({
      agent: 'claude-code',
      cwd: env.repoDir,
      sessionId: 'sess-loop-1',
      toolName: 'Bash',
      toolInput: { command: 'npm run typecheck' },
      command: 'npm run typecheck',
      isError: true,
      errorText: errorOutput,
      homeDir: env.homeDir,
      guardStateDir: env.guardStateDir,
      dbPath: env.dbPath,
      preventRunawayCommandEnabled: false,
      nowMs: baseMs + 20_000,
    });

    const afterFourth = store.listRecent({ ruleId: 'shadow_loop_breaker' });
    expect(afterFourth).toHaveLength(1);
    expect(afterFourth[0]?.evidence.metrics?.consecutiveFailures).toBe(4);

    // PreToolUse retry & Failure #5 -> must NOT emit duplicate trace in same streak
    const preRetry = runImmuneShadowPreToolHook({
      agent: 'claude-code',
      cwd: env.repoDir,
      sessionId: 'sess-loop-1',
      toolName: 'Bash',
      toolInput: { command: 'npm run typecheck' },
      homeDir: env.homeDir,
      guardStateDir: env.guardStateDir,
      dbPath: env.dbPath,
      nowMs: baseMs + 23_000,
    });
    expect(preRetry).toHaveLength(0);

    const postFifth = runImmuneShadowPostToolHook({
      agent: 'claude-code',
      cwd: env.repoDir,
      sessionId: 'sess-loop-1',
      toolName: 'Bash',
      toolInput: { command: 'npm run typecheck' },
      isError: true,
      errorText: errorOutput,
      homeDir: env.homeDir,
      guardStateDir: env.guardStateDir,
      dbPath: env.dbPath,
      nowMs: baseMs + 25_000,
    });
    expect(postFifth).toHaveLength(0);
    expect(store.listRecent({ ruleId: 'shadow_loop_breaker' })).toHaveLength(1);
  });

  it('runImmuneShadowStopHook evaluates mutated files vs verify commands, handles markdown-only edits, and clears turn mutatedFiles', async () => {
    const env = await setupIsolatedEnv();
    const store = createImmuneTraceStore({ dbPath: env.dbPath });
    const baseMs = 1_700_002_000_000;

    // Case A: TS code modified without verification -> triggers shadow_unverified_stop & resets mutatedFiles
    runImmuneShadowPostToolHook({
      agent: 'codex',
      cwd: env.repoDir,
      sessionId: 'sess-stop-1',
      toolName: 'edit_file',
      toolInput: { file_path: 'src/index.ts' },
      isError: false,
      homeDir: env.homeDir,
      guardStateDir: env.guardStateDir,
      dbPath: env.dbPath,
      nowMs: baseMs,
    });

    const stopTraceA = runImmuneShadowStopHook({
      agent: 'codex',
      cwd: env.repoDir,
      sessionId: 'sess-stop-1',
      homeDir: env.homeDir,
      guardStateDir: env.guardStateDir,
      dbPath: env.dbPath,
      nowMs: baseMs + 1_000,
    });
    expect(stopTraceA).not.toBeNull();
    expect(stopTraceA?.ruleId).toBe('shadow_unverified_stop');
    expect(stopTraceA?.evidence.affectedFiles).toEqual(['src/index.ts']);

    // Immediate second Stop with no new edits -> mutatedFiles was cleared, so null
    const stopTraceAfterClear = runImmuneShadowStopHook({
      agent: 'codex',
      cwd: env.repoDir,
      sessionId: 'sess-stop-1',
      homeDir: env.homeDir,
      guardStateDir: env.guardStateDir,
      dbPath: env.dbPath,
      nowMs: baseMs + 2_000,
    });
    expect(stopTraceAfterClear).toBeNull();

    // Case B: TS code modified + matching TS test command -> does NOT trigger
    runImmuneShadowPostToolHook({
      agent: 'codex',
      cwd: env.repoDir,
      sessionId: 'sess-stop-2',
      toolName: 'write_file',
      toolInput: { file_path: 'src/feature.ts', content: 'export const f = 1;\n' },
      isError: false,
      homeDir: env.homeDir,
      guardStateDir: env.guardStateDir,
      dbPath: env.dbPath,
      nowMs: baseMs + 3_000,
    });
    runImmuneShadowPostToolHook({
      agent: 'codex',
      cwd: env.repoDir,
      sessionId: 'sess-stop-2',
      toolName: 'bash',
      toolInput: { command: 'npx vitest run tests/feature.test.ts' },
      isError: false,
      homeDir: env.homeDir,
      guardStateDir: env.guardStateDir,
      dbPath: env.dbPath,
      nowMs: baseMs + 4_000,
    });
    const stopTraceB = runImmuneShadowStopHook({
      agent: 'codex',
      cwd: env.repoDir,
      sessionId: 'sess-stop-2',
      homeDir: env.homeDir,
      guardStateDir: env.guardStateDir,
      dbPath: env.dbPath,
      nowMs: baseMs + 5_000,
    });
    expect(stopTraceB).toBeNull();

    // Case C: Pure Markdown edit -> does NOT trigger
    runImmuneShadowPostToolHook({
      agent: 'codex',
      cwd: env.repoDir,
      sessionId: 'sess-stop-3',
      toolName: 'write_file',
      toolInput: { file_path: 'README.md', content: '# Notes\n' },
      isError: false,
      homeDir: env.homeDir,
      guardStateDir: env.guardStateDir,
      dbPath: env.dbPath,
      nowMs: baseMs + 6_000,
    });
    const stopTraceC = runImmuneShadowStopHook({
      agent: 'codex',
      cwd: env.repoDir,
      sessionId: 'sess-stop-3',
      homeDir: env.homeDir,
      guardStateDir: env.guardStateDir,
      dbPath: env.dbPath,
      nowMs: baseMs + 7_000,
    });
    expect(stopTraceC).toBeNull();

    expect(store.listRecent({ ruleId: 'shadow_unverified_stop' })).toHaveLength(1);
  });

  it('Claude and Codex Stop hooks trigger shadow_unverified_stop silently and pass PostToolUse errorText', async () => {
    const env = await setupIsolatedEnv();
    const store = createImmuneTraceStore({ dbPath: env.dbPath });
    let now = 1_700_003_000_000;

    // 1) Claude Code: edit_file -> Stop -> records shadow_unverified_stop with empty stdoutJson
    await handleClaudeHook(
      {
        hook_event_name: 'PostToolUse',
        session_id: 'claude-stop-sess',
        cwd: env.repoDir,
        tool_name: 'Edit',
        tool_input: {
          file_path: 'src/claude-change.ts',
          old_string: 'a',
          new_string: 'b',
        },
      },
      {
        sendBeacon: async () => true,
        now: () => (now += 1000),
        homeDir: env.homeDir,
        guardStateDir: env.guardStateDir,
        policyDbPath: env.dbPath,
        preventRunawayCommandEnabled: false,
      },
    );

    const claudeStopResult = await handleClaudeHook(
      {
        hook_event_name: 'Stop',
        session_id: 'claude-stop-sess',
        cwd: env.repoDir,
      },
      {
        sendBeacon: async () => true,
        now: () => (now += 1000),
        homeDir: env.homeDir,
        guardStateDir: env.guardStateDir,
        policyDbPath: env.dbPath,
      },
    );
    expect(claudeStopResult).toEqual({});

    // 2) Codex: apply_patch -> Stop -> records shadow_unverified_stop with empty stdoutJson
    await handleCodexHook(
      {
        hook_event_name: 'PostToolUse',
        session_id: 'codex-stop-sess',
        cwd: env.repoDir,
        tool_name: 'apply_patch',
        tool_input: {
          input: '*** Begin Patch\n*** Update File: src/codex-change.ts\n+export const c = 1;\n*** End Patch',
        },
      },
      {
        sendBeacon: async () => true,
        now: () => (now += 1000),
        homeDir: env.homeDir,
        guardStateDir: env.guardStateDir,
        policyDbPath: env.dbPath,
        preventRunawayCommandEnabled: false,
      },
    );

    const codexStopResult = await handleCodexHook(
      {
        hook_event_name: 'Stop',
        session_id: 'codex-stop-sess',
        cwd: env.repoDir,
      },
      {
        sendBeacon: async () => true,
        now: () => (now += 1000),
        homeDir: env.homeDir,
        guardStateDir: env.guardStateDir,
        policyDbPath: env.dbPath,
      },
    );
    expect(codexStopResult).toEqual({});

    // 3) Codex PostToolUse is_error: true passes errorText to record shadow_loop_breaker on 4th failure
    for (let i = 0; i < 4; i += 1) {
      await handleCodexHook(
        {
          hook_event_name: 'PostToolUse',
          session_id: 'codex-loop-sess',
          cwd: env.repoDir,
          tool_name: 'exec_command',
          tool_input: { command: ['zsh', '-lc', 'npm test'] },
          is_error: true,
          stderr: 'AssertionError: expected 1 to equal 2',
        },
        {
          sendBeacon: async () => true,
          sendBeaconWithHint: async () => undefined,
          now: () => (now += 1000),
          homeDir: env.homeDir,
          guardStateDir: env.guardStateDir,
          policyDbPath: env.dbPath,
          preventRunawayCommandEnabled: false,
        },
      );
    }

    const unverifiedStops = store.listRecent({ ruleId: 'shadow_unverified_stop' });
    expect(unverifiedStops).toHaveLength(2);
    expect(store.listRecent({ ruleId: 'shadow_loop_breaker' })).toHaveLength(1);
  });

  it('derives sandboxed trace.db from homeDir when dbPath is omitted to prevent leaking into host ~/.smartflow/trace.db', async () => {
    const env = await setupIsolatedEnv();
    const sandboxSmartflowDir = path.join(env.homeDir, '.smartflow');
    await mkdir(sandboxSmartflowDir, { recursive: true });
    const sandboxDbPath = path.join(sandboxSmartflowDir, 'trace.db');

    runImmuneShadowPreToolHook({
      agent: 'claude-code',
      cwd: env.repoDir,
      sessionId: 'sandbox-home-test',
      projectKey: 'sandbox-proj',
      toolName: 'Bash',
      toolInput: { command: 'git commit --no-verify -m "test"' },
      homeDir: env.homeDir,
      guardStateDir: env.guardStateDir,
      // Intentionally omit dbPath!
      nowMs: 1_700_005_000_000,
    });

    const sandboxStore = createImmuneTraceStore({ dbPath: sandboxDbPath });
    const records = sandboxStore.listRecent({ ruleId: 'shadow_evidence_tamper' });
    expect(records).toHaveLength(1);
    expect(records[0]?.projectKey).toBe('sandbox-proj');
  });

  it('strictly fails open without throwing on corrupt state files, invalid directories, or malformed payloads', async () => {
    const env = await setupIsolatedEnv();
    const blockingFile = path.join(env.root, 'not-a-directory');
    await writeFile(blockingFile, 'occupied', 'utf8');

    // Corrupt existing shadow state file
    const corruptGuardDir = path.join(env.root, 'corrupt-guard');
    await mkdir(corruptGuardDir, { recursive: true });
    await writeFile(path.join(corruptGuardDir, 'corrupt.json'), '{not-json', 'utf8');

    const throwingToolInput = {};
    Object.defineProperty(throwingToolInput, 'command', {
      get() {
        throw new Error('boom');
      },
    });

    expect(() =>
      runImmuneShadowPreToolHook({
        agent: 'claude-code',
        sessionId: 'bad-sess',
        cwd: env.repoDir,
        toolName: 'Bash',
        toolInput: throwingToolInput,
        guardStateDir: blockingFile,
        dbPath: path.join(blockingFile, 'trace.db'),
      }),
    ).not.toThrow();

    expect(
      runImmuneShadowPreToolHook({
        agent: 'claude-code',
        sessionId: 'bad-sess',
        cwd: env.repoDir,
        toolName: 'Bash',
        toolInput: throwingToolInput,
        guardStateDir: blockingFile,
        dbPath: path.join(blockingFile, 'trace.db'),
      }),
    ).toEqual([]);

    expect(() =>
      runImmuneShadowPostToolHook({
        agent: 'codex',
        sessionId: 'bad-sess',
        cwd: env.repoDir,
        toolName: 'bash',
        toolInput: { command: 'npm test' },
        isError: true,
        errorText: 'TypeError: x is not a function',
        guardStateDir: blockingFile,
        dbPath: path.join(blockingFile, 'trace.db'),
      }),
    ).not.toThrow();

    expect(
      runImmuneShadowStopHook({
        agent: 'codex',
        sessionId: 'bad-sess',
        cwd: env.repoDir,
        guardStateDir: blockingFile,
        dbPath: path.join(blockingFile, 'trace.db'),
      }),
    ).toBeNull();

    // Non-existent db parent directory must fail open and not create directory
    const missingDbPath = path.join(env.root, 'non-existent-dir', 'trace.db');
    const trace = runImmuneShadowPreToolHook({
      agent: 'claude-code',
      sessionId: 'bad-db-sess',
      cwd: env.repoDir,
      toolName: 'Bash',
      toolInput: { command: 'git commit --no-verify -m "x"' },
      guardStateDir: env.guardStateDir,
      dbPath: missingDbPath,
    });
    expect(trace).toHaveLength(1);
    expect(existsSync(missingDbPath)).toBe(false);
  });
});
