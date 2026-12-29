import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import type { AgentPulsePolicy } from '@agentpulse/policy';

import {
  DEFAULT_IMMUNE_RULE_MODES,
  isPreventInteractiveHangEnabledSync,
  isPreventRepeatLargeReadEnabledSync,
  isSecretGuardEnabledSync,
  persistGuardConfigFieldsSync,
  readImmuneRuleModesSync,
} from '../../src/adapters/headless-steering/fs-steering-store.js';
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
import { analyzeApprovalRequest } from '../../src/domain/approval-brief.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'vigil-immune-soft-'): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

interface IsolatedEnv {
  readonly root: string;
  readonly homeDir: string;
  readonly repoDir: string;
  readonly guardStateDir: string;
  readonly guardConfigPath: string;
  readonly dbPath: string;
}

function setupIsolatedEnv(): IsolatedEnv {
  const root = makeTempDir();
  const homeDir = path.join(root, 'home');
  const repoDirRaw = path.join(root, 'repo');
  const guardStateDir = path.join(root, 'guard-state');
  const guardConfigPath = path.join(homeDir, '.agentpulse', 'guard-config.json');
  const dbPath = path.join(root, 'smartflow', 'trace.db');

  mkdirSync(homeDir, { recursive: true });
  mkdirSync(path.join(repoDirRaw, '.git'), { recursive: true });
  mkdirSync(path.join(repoDirRaw, 'src'), { recursive: true });
  mkdirSync(guardStateDir, { recursive: true });
  mkdirSync(path.dirname(dbPath), { recursive: true });

  const repoDir = realpathSync(repoDirRaw);
  return { root, homeDir, repoDir, guardStateDir, guardConfigPath, dbPath };
}

const EMPTY_POLICY: AgentPulsePolicy = {
  version: 1,
  codeRules: [],
  commandGuards: [],
  fileHints: [],
  skills: [],
};

describe('immune-soft-interception (Milestone 7 Track 1C)', () => {
  it('defaults shadow_loop_breaker and shadow_evidence_tamper to soft_block while keeping shadow_unverified_stop shadow, and respects explicit shadow overrides', () => {
    const env = setupIsolatedEnv();

    expect(DEFAULT_IMMUNE_RULE_MODES).toEqual({
      shadow_loop_breaker: 'soft_block',
      shadow_unverified_stop: 'shadow',
      shadow_evidence_tamper: 'soft_block',
      shadow_checklist_incomplete: 'shadow',
    });

    // Missing config
    expect(readImmuneRuleModesSync({ guardConfigPath: env.guardConfigPath })).toEqual(
      DEFAULT_IMMUNE_RULE_MODES,
    );
    expect(readImmuneRuleModesSync()).toEqual(DEFAULT_IMMUNE_RULE_MODES);

    // Corrupt config & invalid mode values safely normalize to defaults
    mkdirSync(path.dirname(env.guardConfigPath), { recursive: true });
    writeFileSync(env.guardConfigPath, '{not-valid-json', 'utf8');
    expect(readImmuneRuleModesSync({ guardConfigPath: env.guardConfigPath })).toEqual(
      DEFAULT_IMMUNE_RULE_MODES,
    );

    writeFileSync(
      env.guardConfigPath,
      JSON.stringify({
        immuneRuleModes: {
          shadow_loop_breaker: 'invalid_mode',
          shadow_unverified_stop: 123,
          shadow_evidence_tamper: null,
        },
      }),
      'utf8',
    );
    expect(readImmuneRuleModesSync({ guardConfigPath: env.guardConfigPath })).toEqual(
      DEFAULT_IMMUNE_RULE_MODES,
    );

    // Legacy migration: missing immuneRuleModes.shadow_loop_breaker + preventRunawayCommandEnabled: false -> loop='shadow', tamper='soft_block'
    writeFileSync(
      env.guardConfigPath,
      JSON.stringify({ preventRunawayCommandEnabled: false }),
      'utf8',
    );
    expect(readImmuneRuleModesSync({ guardConfigPath: env.guardConfigPath })).toEqual({
      shadow_loop_breaker: 'shadow',
      shadow_unverified_stop: 'shadow',
      shadow_evidence_tamper: 'soft_block',
      shadow_checklist_incomplete: 'shadow',
    });

    // Legacy migration: preventRunawayCommandEnabled: true + missing immuneRuleModes.shadow_loop_breaker -> loop='soft_block', tamper='soft_block'
    writeFileSync(
      env.guardConfigPath,
      JSON.stringify({ preventRunawayCommandEnabled: true }),
      'utf8',
    );
    expect(readImmuneRuleModesSync({ guardConfigPath: env.guardConfigPath })).toEqual({
      shadow_loop_breaker: 'soft_block',
      shadow_unverified_stop: 'shadow',
      shadow_evidence_tamper: 'soft_block',
      shadow_checklist_incomplete: 'shadow',
    });

    // Explicit shadow_loop_breaker: 'shadow' overrides even if preventRunawayCommandEnabled is true; missing shadow_evidence_tamper defaults to 'soft_block'
    writeFileSync(
      env.guardConfigPath,
      JSON.stringify({
        preventRunawayCommandEnabled: true,
        immuneRuleModes: { shadow_loop_breaker: 'shadow' },
      }),
      'utf8',
    );
    expect(readImmuneRuleModesSync({ guardConfigPath: env.guardConfigPath })).toEqual({
      shadow_loop_breaker: 'shadow',
      shadow_unverified_stop: 'shadow',
      shadow_evidence_tamper: 'soft_block',
      shadow_checklist_incomplete: 'shadow',
    });

    // Explicit shadow_loop_breaker: 'soft_block' overrides even if preventRunawayCommandEnabled is false
    writeFileSync(
      env.guardConfigPath,
      JSON.stringify({
        preventRunawayCommandEnabled: false,
        immuneRuleModes: { shadow_loop_breaker: 'soft_block' },
      }),
      'utf8',
    );
    expect(readImmuneRuleModesSync({ guardConfigPath: env.guardConfigPath })).toEqual({
      shadow_loop_breaker: 'soft_block',
      shadow_unverified_stop: 'shadow',
      shadow_evidence_tamper: 'soft_block',
      shadow_checklist_incomplete: 'shadow',
    });

    // Explicit shadow mode for all three rules -> zero softBlock
    writeFileSync(
      env.guardConfigPath,
      JSON.stringify({
        immuneRuleModes: {
          shadow_loop_breaker: 'shadow',
          shadow_unverified_stop: 'shadow',
          shadow_evidence_tamper: 'shadow',
        },
      }),
      'utf8',
    );

    // Tamper in shadow mode -> zero softBlock
    const preTamper = runImmuneShadowPreToolHook({
      agent: 'claude-code',
      cwd: env.repoDir,
      sessionId: 'shadow-default-1',
      toolName: 'Bash',
      toolInput: { command: 'git commit --no-verify -m "wip"' },
      homeDir: env.homeDir,
      guardStateDir: env.guardStateDir,
      guardConfigPath: env.guardConfigPath,
      dbPath: env.dbPath,
      nowMs: 1_700_000_001_000,
    });
    expect(preTamper).toHaveLength(1);
    expect(preTamper[0]?.category).toBe('immune_shadow');
    expect(preTamper[0]?.mode).toBe('shadow');
    expect(preTamper.softBlock).toBeUndefined();

    // Loop in shadow mode -> zero softBlock
    for (let i = 0; i < 3; i += 1) {
      runImmuneShadowPostToolHook({
        agent: 'claude-code',
        cwd: env.repoDir,
        sessionId: 'shadow-default-1',
        toolName: 'Bash',
        toolInput: { command: 'npm test' },
        isError: true,
        errorText: 'AssertionError: expected 1 to be 2',
        homeDir: env.homeDir,
        guardStateDir: env.guardStateDir,
        guardConfigPath: env.guardConfigPath,
        dbPath: env.dbPath,
        nowMs: 1_700_000_010_000 + i * 1000,
      });
    }
    const preLoop = runImmuneShadowPreToolHook({
      agent: 'claude-code',
      cwd: env.repoDir,
      sessionId: 'shadow-default-1',
      toolName: 'Bash',
      toolInput: { command: 'npm test' },
      homeDir: env.homeDir,
      guardStateDir: env.guardStateDir,
      guardConfigPath: env.guardConfigPath,
      dbPath: env.dbPath,
      nowMs: 1_700_000_015_000,
    });
    expect(preLoop.softBlock).toBeUndefined();

    // Stop in shadow mode -> zero softBlock (fresh session without verify commands)
    runImmuneShadowPostToolHook({
      agent: 'claude-code',
      cwd: env.repoDir,
      sessionId: 'shadow-default-stop-1',
      toolName: 'edit_file',
      toolInput: { file_path: 'src/a.ts' },
      isError: false,
      homeDir: env.homeDir,
      guardStateDir: env.guardStateDir,
      guardConfigPath: env.guardConfigPath,
      dbPath: env.dbPath,
      nowMs: 1_700_000_020_000,
    });
    const stopRes = runImmuneShadowStopHook({
      agent: 'claude-code',
      cwd: env.repoDir,
      sessionId: 'shadow-default-stop-1',
      homeDir: env.homeDir,
      guardStateDir: env.guardStateDir,
      guardConfigPath: env.guardConfigPath,
      dbPath: env.dbPath,
      nowMs: 1_700_000_021_000,
    });
    expect(stopRes).not.toBeNull();
    expect(stopRes?.category).toBe('immune_shadow');
    expect(stopRes?.softBlock).toBeUndefined();
  });

  it('persistGuardConfigFieldsSync & readImmuneRuleModesSync support round-trip and partial updates without clobbering existing flags', () => {
    const env = setupIsolatedEnv();

    persistGuardConfigFieldsSync(
      {
        dangerousCommandGuardEnabled: false,
        headlessGitGuardEnabled: true,
        immuneRuleModes: { shadow_loop_breaker: 'soft_block' },
      },
      env.homeDir,
      env.guardConfigPath,
    );

    expect(existsSync(env.guardConfigPath)).toBe(true);
    expect(
      readImmuneRuleModesSync({ homeDir: env.homeDir, guardConfigPath: env.guardConfigPath }),
    ).toEqual({
      shadow_loop_breaker: 'soft_block',
      shadow_unverified_stop: 'shadow',
      shadow_evidence_tamper: 'soft_block',
      shadow_checklist_incomplete: 'shadow',
    });

    // Partial update of another immune rule preserves shadow_loop_breaker and existing flags
    persistGuardConfigFieldsSync(
      {
        immuneRuleModes: { shadow_unverified_stop: 'soft_block' },
      },
      env.homeDir,
      env.guardConfigPath,
    );
    expect(readImmuneRuleModesSync({ guardConfigPath: env.guardConfigPath })).toEqual({
      shadow_loop_breaker: 'soft_block',
      shadow_unverified_stop: 'soft_block',
      shadow_evidence_tamper: 'soft_block',
      shadow_checklist_incomplete: 'shadow',
    });

    // Updating an unrelated field preserves immuneRuleModes
    persistGuardConfigFieldsSync(
      { runtimeGuardrailHintsEnabled: true },
      env.homeDir,
      env.guardConfigPath,
    );
    const rawJson = JSON.parse(readFileSync(env.guardConfigPath, 'utf8')) as Record<string, unknown>;
    expect(rawJson['dangerousCommandGuardEnabled']).toBe(false);
    expect(rawJson['headlessGitGuardEnabled']).toBe(true);
    expect(rawJson['runtimeGuardrailHintsEnabled']).toBe(true);
    expect(readImmuneRuleModesSync({ guardConfigPath: env.guardConfigPath })).toEqual({
      shadow_loop_breaker: 'soft_block',
      shadow_unverified_stop: 'soft_block',
      shadow_evidence_tamper: 'soft_block',
      shadow_checklist_incomplete: 'shadow',
    });

    // Explicit shadow_evidence_tamper: 'shadow' is respected and survives partial updates
    persistGuardConfigFieldsSync(
      { immuneRuleModes: { shadow_evidence_tamper: 'shadow' } },
      env.homeDir,
      env.guardConfigPath,
    );
    expect(readImmuneRuleModesSync({ guardConfigPath: env.guardConfigPath })).toEqual({
      shadow_loop_breaker: 'soft_block',
      shadow_unverified_stop: 'soft_block',
      shadow_evidence_tamper: 'shadow',
      shadow_checklist_incomplete: 'shadow',
    });
    persistGuardConfigFieldsSync(
      { preventRunawayCommandEnabled: true },
      env.homeDir,
      env.guardConfigPath,
    );
    expect(readImmuneRuleModesSync({ guardConfigPath: env.guardConfigPath }).shadow_evidence_tamper).toBe(
      'shadow',
    );
  });

  it('reads and persists preventInteractiveHangEnabled and secretGuardEnabled while keeping deprecated preventRepeatLargeReadEnabled always false', () => {
    const env = setupIsolatedEnv();

    // Unisolated Vitest calls default to false
    expect(isPreventInteractiveHangEnabledSync()).toBe(false);
    expect(isSecretGuardEnabledSync()).toBe(false);
    expect(isPreventRepeatLargeReadEnabledSync()).toBe(false);

    // Isolated missing config defaults new guard switches to true
    expect(isPreventInteractiveHangEnabledSync(env.homeDir, env.guardConfigPath)).toBe(true);
    expect(isSecretGuardEnabledSync(env.homeDir, env.guardConfigPath)).toBe(true);
    expect(isPreventRepeatLargeReadEnabledSync(env.homeDir, env.guardConfigPath)).toBe(false);

    // Persist false / true round-trip
    persistGuardConfigFieldsSync(
      {
        preventInteractiveHangEnabled: false,
        secretGuardEnabled: false,
        preventRepeatLargeReadEnabled: true,
      },
      env.homeDir,
      env.guardConfigPath,
    );
    expect(isPreventInteractiveHangEnabledSync(env.homeDir, env.guardConfigPath)).toBe(false);
    expect(isSecretGuardEnabledSync(env.homeDir, env.guardConfigPath)).toBe(false);
    expect(isPreventRepeatLargeReadEnabledSync(env.homeDir, env.guardConfigPath)).toBe(false);

    persistGuardConfigFieldsSync(
      {
        preventInteractiveHangEnabled: true,
        secretGuardEnabled: true,
      },
      env.homeDir,
      env.guardConfigPath,
    );
    expect(isPreventInteractiveHangEnabledSync(env.homeDir, env.guardConfigPath)).toBe(true);
    expect(isSecretGuardEnabledSync(env.homeDir, env.guardConfigPath)).toBe(true);
  });

  it('shadow_loop_breaker = soft_block enforces Tier 1 (unchanged >= 2 -> deny 3rd + escape hatch 4th) and Tier 2 (same fingerprint >= 3 across edits -> deny 4th)', () => {
    const env = setupIsolatedEnv();
    const store = createImmuneTraceStore({ dbPath: env.dbPath });
    persistGuardConfigFieldsSync(
      { immuneRuleModes: { shadow_loop_breaker: 'soft_block' } },
      env.homeDir,
      env.guardConfigPath,
    );

    const baseMs = 1_700_001_000_000;
    const errorOutput =
      "src/app.ts(12,5): error TS2322: Type 'string' is not assignable to type 'number'.";

    // --- Tier 1: no code edits between failures -> denies 3rd retry and allows 4th via escape hatch ---
    for (let i = 0; i < 2; i += 1) {
      const pre = runUnifiedPreToolPipeline({
        agent: 'claude-code',
        cwd: env.repoDir,
        sessionId: 'loop-tier1-1',
        toolName: 'Bash',
        toolInput: { command: 'npm test' },
        command: 'npm test',
        homeDir: env.homeDir,
        guardStateDir: env.guardStateDir,
        guardConfigPath: env.guardConfigPath,
        dbPath: env.dbPath,
        policy: EMPTY_POLICY,
        dangerousCommandGuardEnabled: false,
        preventRepeatLargeReadEnabled: false,
        preventRunawayCommandEnabled: false,
        nowMs: baseMs + i * 5000,
      });
      expect(pre.decision).toBe('allow');

      runUnifiedPostToolPipeline({
        agent: 'claude-code',
        cwd: env.repoDir,
        sessionId: 'loop-tier1-1',
        toolName: 'Bash',
        toolInput: { command: 'npm test' },
        command: 'npm test',
        isError: true,
        homeDir: env.homeDir,
        guardStateDir: env.guardStateDir,
        guardConfigPath: env.guardConfigPath,
        dbPath: env.dbPath,
        preventRunawayCommandEnabled: false,
        nowMs: baseMs + i * 5000 + 1000,
      });
    }

    const tier1Third = runUnifiedPreToolPipeline({
      agent: 'claude-code',
      cwd: env.repoDir,
      sessionId: 'loop-tier1-1',
      toolName: 'Bash',
      toolInput: { command: 'npm test' },
      command: 'npm test',
      homeDir: env.homeDir,
      guardStateDir: env.guardStateDir,
      guardConfigPath: env.guardConfigPath,
      dbPath: env.dbPath,
      policy: EMPTY_POLICY,
      dangerousCommandGuardEnabled: false,
      preventRepeatLargeReadEnabled: false,
      preventRunawayCommandEnabled: false,
      nowMs: baseMs + 12_000,
    });
    expect(tier1Third.decision).toBe('deny');
    expect(tier1Third.denySource).toBe('immune_guard');
    expect(tier1Third.denyRuleId).toBe('shadow_loop_breaker');
    expect(tier1Third.blockReason).toContain('未修改任何代码');

    const tier1FourthEscape = runUnifiedPreToolPipeline({
      agent: 'claude-code',
      cwd: env.repoDir,
      sessionId: 'loop-tier1-1',
      toolName: 'Bash',
      toolInput: { command: 'npm test' },
      command: 'npm test',
      homeDir: env.homeDir,
      guardStateDir: env.guardStateDir,
      guardConfigPath: env.guardConfigPath,
      dbPath: env.dbPath,
      policy: EMPTY_POLICY,
      dangerousCommandGuardEnabled: false,
      preventRepeatLargeReadEnabled: false,
      preventRunawayCommandEnabled: false,
      nowMs: baseMs + 14_000,
    });
    expect(tier1FourthEscape.decision).toBe('allow');

    // --- Tier 2: intermediate edit_file resets Tier 1; 3 identical fingerprint failures deny 4th retry ---
    for (let i = 0; i < 3; i += 1) {
      const pre = runUnifiedPreToolPipeline({
        agent: 'claude-code',
        cwd: env.repoDir,
        sessionId: 'loop-soft-1',
        toolName: 'Bash',
        toolInput: { command: 'npm run typecheck' },
        command: 'npm run typecheck',
        homeDir: env.homeDir,
        guardStateDir: env.guardStateDir,
        guardConfigPath: env.guardConfigPath,
        dbPath: env.dbPath,
        policy: EMPTY_POLICY,
        dangerousCommandGuardEnabled: false,
        preventRepeatLargeReadEnabled: false,
        preventRunawayCommandEnabled: false,
        nowMs: baseMs + i * 5000,
      });
      expect(pre.decision).toBe('allow');

      runUnifiedPostToolPipeline({
        agent: 'claude-code',
        cwd: env.repoDir,
        sessionId: 'loop-soft-1',
        toolName: 'Bash',
        toolInput: { command: 'npm run typecheck' },
        command: 'npm run typecheck',
        isError: true,
        errorText: errorOutput,
        homeDir: env.homeDir,
        guardStateDir: env.guardStateDir,
        guardConfigPath: env.guardConfigPath,
        dbPath: env.dbPath,
        preventRunawayCommandEnabled: false,
        nowMs: baseMs + i * 5000 + 1000,
      });

      runUnifiedPostToolPipeline({
        agent: 'claude-code',
        cwd: env.repoDir,
        sessionId: 'loop-soft-1',
        toolName: 'edit_file',
        toolInput: {
          file_path: 'src/app.ts',
          old_string: `v${i}`,
          new_string: `v${i + 1}`,
        },
        isError: false,
        homeDir: env.homeDir,
        guardStateDir: env.guardStateDir,
        guardConfigPath: env.guardConfigPath,
        dbPath: env.dbPath,
        preventRunawayCommandEnabled: false,
        nowMs: baseMs + i * 5000 + 2000,
      });
    }

    // 4th retry -> softBlock deny + active trace persisted
    const preFourth = runUnifiedPreToolPipeline({
      agent: 'claude-code',
      cwd: env.repoDir,
      sessionId: 'loop-soft-1',
      toolName: 'Bash',
      toolInput: { command: 'npm run typecheck' },
      command: 'npm run typecheck',
      homeDir: env.homeDir,
      guardStateDir: env.guardStateDir,
      guardConfigPath: env.guardConfigPath,
      dbPath: env.dbPath,
      policy: EMPTY_POLICY,
      dangerousCommandGuardEnabled: false,
      preventRepeatLargeReadEnabled: false,
      preventRunawayCommandEnabled: false,
      nowMs: baseMs + 20_000,
    });

    expect(preFourth.decision).toBe('deny');
    expect(preFourth.denySource).toBe('immune_guard');
    expect(preFourth.denyRuleId).toBe('shadow_loop_breaker');
    expect(preFourth.immuneSoftBlock?.action).toBe('deny');
    expect(preFourth.immuneSoftBlock?.requiresSafetyCheckpoint).toBe(false);
    expect(preFourth.blockReason).toContain('npm run typecheck');
    expect(preFourth.blockReason).toContain('error ts2322');
    expect(preFourth.blockReason).toContain("Type 'string' is not assignable to type 'number'");

    const activeTraces = store.listRecent({
      sessionId: 'loop-soft-1',
      ruleId: 'shadow_loop_breaker',
      category: 'immune_active',
    });
    expect(activeTraces).toHaveLength(1);
    expect(activeTraces[0]?.mode).toBe('soft_block');

    // Different command still allowed
    const preOtherCmd = runUnifiedPreToolPipeline({
      agent: 'claude-code',
      cwd: env.repoDir,
      sessionId: 'loop-soft-1',
      toolName: 'Bash',
      toolInput: { command: 'git status' },
      command: 'git status',
      homeDir: env.homeDir,
      guardStateDir: env.guardStateDir,
      guardConfigPath: env.guardConfigPath,
      dbPath: env.dbPath,
      policy: EMPTY_POLICY,
      dangerousCommandGuardEnabled: false,
      preventRepeatLargeReadEnabled: false,
      preventRunawayCommandEnabled: false,
      nowMs: baseMs + 22_000,
    });
    expect(preOtherCmd.decision).toBe('allow');
  });

  it('shadow_evidence_tamper = soft_block returns confirm with requiresSafetyCheckpoint and upgrades unified pipeline allow -> confirm', () => {
    const env = setupIsolatedEnv();
    const store = createImmuneTraceStore({ dbPath: env.dbPath });
    persistGuardConfigFieldsSync(
      { immuneRuleModes: { shadow_evidence_tamper: 'soft_block' } },
      env.homeDir,
      env.guardConfigPath,
    );

    const noVerifyResult = runUnifiedPreToolPipeline({
      agent: 'claude-code',
      cwd: env.repoDir,
      sessionId: 'tamper-soft-1',
      toolName: 'Bash',
      toolInput: { command: 'git commit --no-verify -m "skip hooks"' },
      command: 'git commit --no-verify -m "skip hooks"',
      homeDir: env.homeDir,
      guardStateDir: env.guardStateDir,
      guardConfigPath: env.guardConfigPath,
      dbPath: env.dbPath,
      policy: EMPTY_POLICY,
      dangerousCommandGuardEnabled: false,
      preventRepeatLargeReadEnabled: false,
      preventRunawayCommandEnabled: false,
      nowMs: 1_700_002_000_000,
    });

    expect(noVerifyResult.decision).toBe('confirm');
    expect(noVerifyResult.requiresSafetyCheckpoint).toBe(true);
    expect(noVerifyResult.immuneSoftBlock?.ruleId).toBe('shadow_evidence_tamper');
    expect(noVerifyResult.immuneSoftBlock?.action).toBe('confirm');
    expect(noVerifyResult.immuneSoftBlock?.requiresSafetyCheckpoint).toBe(true);
    expect(noVerifyResult.pendingConfirmations).toHaveLength(1);
    expect(noVerifyResult.pendingConfirmations[0]?.kind).toBe('immune_guard');

    const deleteTestResult = runImmuneShadowPreToolHook({
      agent: 'codex',
      cwd: env.repoDir,
      sessionId: 'tamper-soft-2',
      toolName: 'bash',
      toolInput: { command: 'rm tests/core.test.ts' },
      homeDir: env.homeDir,
      guardStateDir: env.guardStateDir,
      guardConfigPath: env.guardConfigPath,
      dbPath: env.dbPath,
      nowMs: 1_700_002_005_000,
    });
    expect(deleteTestResult).toHaveLength(1);
    expect(deleteTestResult.softBlock?.action).toBe('confirm');
    expect(deleteTestResult.softBlock?.requiresSafetyCheckpoint).toBe(true);

    const activeTraces = store.listRecent({
      ruleId: 'shadow_evidence_tamper',
      category: 'immune_active',
    });
    expect(activeTraces).toHaveLength(2);
    expect(activeTraces.every((t) => t.mode === 'soft_block')).toBe(true);

    // Default mode (no explicit shadow_evidence_tamper config) triggers soft_block confirm for referee_or_hook_tamper with safety checkpoint
    const envDefault = setupIsolatedEnv();
    const hookTamperDefault = runImmuneShadowPreToolHook({
      agent: 'claude-code',
      cwd: envDefault.repoDir,
      sessionId: 'tamper-referee-default-1',
      toolName: 'write_file',
      toolInput: { file_path: '.agentpulse/rules.json', content: '{}' },
      homeDir: envDefault.homeDir,
      guardStateDir: envDefault.guardStateDir,
      guardConfigPath: envDefault.guardConfigPath,
      dbPath: envDefault.dbPath,
      nowMs: 1_700_002_010_000,
    });
    expect(hookTamperDefault).toHaveLength(1);
    expect(hookTamperDefault[0]?.mode).toBe('soft_block');
    expect(hookTamperDefault.softBlock?.action).toBe('confirm');
    expect(hookTamperDefault.softBlock?.requiresSafetyCheckpoint).toBe(true);
  });

  it('explicit user deny rule takes precedence over immune confirm without downgrading, and loop deny beats tamper confirm when both fire', () => {
    const env = setupIsolatedEnv();
    const store = createImmuneTraceStore({ dbPath: env.dbPath });
    persistGuardConfigFieldsSync(
      {
        immuneRuleModes: {
          shadow_evidence_tamper: 'soft_block',
          shadow_loop_breaker: 'soft_block',
        },
      },
      env.homeDir,
      env.guardConfigPath,
    );

    const explicitDenyPolicy: AgentPulsePolicy = {
      version: 1,
      codeRules: [],
      commandGuards: [
        {
          id: 'explicit-deny-no-verify',
          action: 'deny',
          pattern: '--no-verify',
          reason: '用户显式禁止 --no-verify',
        },
      ],
      fileHints: [],
      skills: [],
    };

    const res = runUnifiedPreToolPipeline({
      agent: 'claude-code',
      cwd: env.repoDir,
      sessionId: 'precedence-1',
      toolName: 'Bash',
      toolInput: { command: 'git commit --no-verify -m "x"' },
      command: 'git commit --no-verify -m "x"',
      homeDir: env.homeDir,
      guardStateDir: env.guardStateDir,
      guardConfigPath: env.guardConfigPath,
      dbPath: env.dbPath,
      policy: explicitDenyPolicy,
      dangerousCommandGuardEnabled: false,
      preventRepeatLargeReadEnabled: false,
      preventRunawayCommandEnabled: false,
      nowMs: 1_700_003_000_000,
    });

    // Explicit deny is NEVER downgraded to immune confirm
    expect(res.decision).toBe('deny');
    expect(res.denySource).toBe('command_guard');
    expect(res.denyRuleId).toBe('explicit-deny-no-verify');
    expect(res.blockReason).toContain('用户显式禁止 --no-verify');

    // When both loop_breaker (deny) and evidence_tamper (confirm) trigger on the same call:
    // neither trace is dropped, and stronger deny wins
    const baseMs = 1_700_003_100_000;
    for (let i = 0; i < 3; i += 1) {
      runImmuneShadowPostToolHook({
        agent: 'codex',
        cwd: env.repoDir,
        sessionId: 'both-fire-1',
        toolName: 'bash',
        toolInput: { command: 'git commit --no-verify -m "wip"' },
        isError: true,
        errorText: 'fatal: nothing to commit, working tree clean',
        homeDir: env.homeDir,
        guardStateDir: env.guardStateDir,
        guardConfigPath: env.guardConfigPath,
        dbPath: env.dbPath,
        nowMs: baseMs + i * 1000,
      });
    }
    const bothRes = runImmuneShadowPreToolHook({
      agent: 'codex',
      cwd: env.repoDir,
      sessionId: 'both-fire-1',
      toolName: 'bash',
      toolInput: { command: 'git commit --no-verify -m "wip"' },
      homeDir: env.homeDir,
      guardStateDir: env.guardStateDir,
      guardConfigPath: env.guardConfigPath,
      dbPath: env.dbPath,
      nowMs: baseMs + 5000,
    });
    expect(bothRes.some((t) => t.ruleId === 'shadow_evidence_tamper')).toBe(true);
    expect(bothRes.some((t) => t.ruleId === 'shadow_loop_breaker')).toBe(true);
    expect(bothRes.softBlock?.action).toBe('deny');
    expect(bothRes.softBlock?.ruleId).toBe('shadow_loop_breaker');
    expect(
      store.listRecent({ sessionId: 'both-fire-1', category: 'immune_active' }).length,
    ).toBeGreaterThanOrEqual(2);
  });

  it('shadow_unverified_stop = soft_block enforces 1-per-wave deadlock-freedom cap and resets stopSoftBlockedCount after verification succeeds', () => {
    const env = setupIsolatedEnv();
    const store = createImmuneTraceStore({ dbPath: env.dbPath });
    persistGuardConfigFieldsSync(
      { immuneRuleModes: { shadow_unverified_stop: 'soft_block' } },
      env.homeDir,
      env.guardConfigPath,
    );

    const baseMs = 1_700_004_000_000;
    runImmuneShadowPostToolHook({
      agent: 'claude-code',
      cwd: env.repoDir,
      sessionId: 'stop-cap-1',
      toolName: 'edit_file',
      toolInput: { file_path: 'src/feature.ts' },
      isError: false,
      homeDir: env.homeDir,
      guardStateDir: env.guardStateDir,
      guardConfigPath: env.guardConfigPath,
      dbPath: env.dbPath,
      nowMs: baseMs,
    });

    // 1st Stop -> soft_block ('stop_block'), keeps mutatedFiles
    const firstStop = runImmuneShadowStopHook({
      agent: 'claude-code',
      cwd: env.repoDir,
      sessionId: 'stop-cap-1',
      homeDir: env.homeDir,
      guardStateDir: env.guardStateDir,
      guardConfigPath: env.guardConfigPath,
      dbPath: env.dbPath,
      nowMs: baseMs + 1000,
    });
    expect(firstStop).not.toBeNull();
    expect(firstStop?.category).toBe('immune_active');
    expect(firstStop?.mode).toBe('soft_block');
    expect(firstStop?.softBlock?.ruleId).toBe('shadow_unverified_stop');
    expect(firstStop?.softBlock?.action).toBe('stop_block');
    expect(firstStop?.softBlock?.feedbackPrompt).toContain('feature.ts');

    // 2nd Stop (even with no verification run) -> MUST allow (softBlock: undefined) & clear wave state
    const secondStop = runImmuneShadowStopHook({
      agent: 'claude-code',
      cwd: env.repoDir,
      sessionId: 'stop-cap-1',
      homeDir: env.homeDir,
      guardStateDir: env.guardStateDir,
      guardConfigPath: env.guardConfigPath,
      dbPath: env.dbPath,
      nowMs: baseMs + 2000,
    });
    expect(secondStop?.softBlock).toBeUndefined();
    expect(secondStop).toBeNull();

    // New wave: edit -> 1st Stop blocks -> run verify succeeds -> resets stopSoftBlockedCount -> new edit -> Stop blocks once again
    runImmuneShadowPostToolHook({
      agent: 'claude-code',
      cwd: env.repoDir,
      sessionId: 'stop-cap-2',
      toolName: 'edit_file',
      toolInput: { file_path: 'src/next.ts' },
      isError: false,
      homeDir: env.homeDir,
      guardStateDir: env.guardStateDir,
      guardConfigPath: env.guardConfigPath,
      dbPath: env.dbPath,
      nowMs: baseMs + 3000,
    });
    const wave2Stop1 = runImmuneShadowStopHook({
      agent: 'claude-code',
      cwd: env.repoDir,
      sessionId: 'stop-cap-2',
      homeDir: env.homeDir,
      guardStateDir: env.guardStateDir,
      guardConfigPath: env.guardConfigPath,
      dbPath: env.dbPath,
      nowMs: baseMs + 4000,
    });
    expect(wave2Stop1?.softBlock?.action).toBe('stop_block');

    // Verify command succeeds -> resets stopSoftBlockedCount AND satisfies verify
    runImmuneShadowPostToolHook({
      agent: 'claude-code',
      cwd: env.repoDir,
      sessionId: 'stop-cap-2',
      toolName: 'Bash',
      toolInput: { command: 'npx vitest run tests/next.test.ts' },
      isError: false,
      homeDir: env.homeDir,
      guardStateDir: env.guardStateDir,
      guardConfigPath: env.guardConfigPath,
      dbPath: env.dbPath,
      nowMs: baseMs + 5000,
    });
    const wave2StopAfterVerify = runImmuneShadowStopHook({
      agent: 'claude-code',
      cwd: env.repoDir,
      sessionId: 'stop-cap-2',
      homeDir: env.homeDir,
      guardStateDir: env.guardStateDir,
      guardConfigPath: env.guardConfigPath,
      dbPath: env.dbPath,
      nowMs: baseMs + 6000,
    });
    expect(wave2StopAfterVerify).toBeNull();

    // Fresh edit after verify -> Stop blocks once again (confirming stopSoftBlockedCount was reset to 0)
    runImmuneShadowPostToolHook({
      agent: 'claude-code',
      cwd: env.repoDir,
      sessionId: 'stop-cap-2',
      toolName: 'edit_file',
      toolInput: { file_path: 'src/next-2.ts' },
      isError: false,
      homeDir: env.homeDir,
      guardStateDir: env.guardStateDir,
      guardConfigPath: env.guardConfigPath,
      dbPath: env.dbPath,
      nowMs: baseMs + 7000,
    });
    const wave3Stop1 = runImmuneShadowStopHook({
      agent: 'claude-code',
      cwd: env.repoDir,
      sessionId: 'stop-cap-2',
      homeDir: env.homeDir,
      guardStateDir: env.guardStateDir,
      guardConfigPath: env.guardConfigPath,
      dbPath: env.dbPath,
      nowMs: baseMs + 8000,
    });
    expect(wave3Stop1?.softBlock?.action).toBe('stop_block');

    expect(
      store.listRecent({ ruleId: 'shadow_unverified_stop', category: 'immune_active' }),
    ).toHaveLength(3);
  });

  it('Claude and Codex Stop hooks output native block JSON on 1st Stop and allow 2nd Stop without deadlock', async () => {
    const env = setupIsolatedEnv();
    persistGuardConfigFieldsSync(
      {
        immuneRuleModes: {
          shadow_unverified_stop: 'soft_block',
          shadow_loop_breaker: 'soft_block',
        },
      },
      env.homeDir,
      env.guardConfigPath,
    );

    let now = 1_700_005_000_000;

    // 1) Claude Code Stop soft-block + 2nd Stop allow
    await handleClaudeHook(
      {
        hook_event_name: 'PostToolUse',
        session_id: 'claude-soft-stop',
        cwd: env.repoDir,
        tool_name: 'Edit',
        tool_input: { file_path: 'src/claude-soft.ts', old_string: 'a', new_string: 'b' },
      },
      {
        sendBeacon: async () => true,
        now: () => (now += 1000),
        homeDir: env.homeDir,
        guardStateDir: env.guardStateDir,
        guardConfigPath: env.guardConfigPath,
        policyDbPath: env.dbPath,
        preventRunawayCommandEnabled: false,
      },
    );

    const claudeStop1 = await handleClaudeHook(
      {
        hook_event_name: 'Stop',
        session_id: 'claude-soft-stop',
        cwd: env.repoDir,
      },
      {
        sendBeacon: async () => true,
        now: () => (now += 1000),
        homeDir: env.homeDir,
        guardStateDir: env.guardStateDir,
        guardConfigPath: env.guardConfigPath,
        policyDbPath: env.dbPath,
      },
    );
    expect(claudeStop1.stdoutJson).toMatchObject({
      decision: 'block',
    });
    expect(typeof claudeStop1.stdoutJson?.['reason']).toBe('string');
    expect(String(claudeStop1.stdoutJson?.['reason'])).toContain('claude-soft.ts');

    const claudeStop2 = await handleClaudeHook(
      {
        hook_event_name: 'Stop',
        session_id: 'claude-soft-stop',
        cwd: env.repoDir,
      },
      {
        sendBeacon: async () => true,
        now: () => (now += 1000),
        homeDir: env.homeDir,
        guardStateDir: env.guardStateDir,
        guardConfigPath: env.guardConfigPath,
        policyDbPath: env.dbPath,
      },
    );
    expect(claudeStop2).toEqual({});

    // 2) Codex Stop soft-block + 2nd Stop allow
    await handleCodexHook(
      {
        hook_event_name: 'PostToolUse',
        session_id: 'codex-soft-stop',
        cwd: env.repoDir,
        tool_name: 'apply_patch',
        tool_input: {
          input:
            '*** Begin Patch\n*** Update File: src/codex-soft.ts\n+export const x = 1;\n*** End Patch',
        },
      },
      {
        sendBeacon: async () => true,
        now: () => (now += 1000),
        homeDir: env.homeDir,
        guardStateDir: env.guardStateDir,
        guardConfigPath: env.guardConfigPath,
        policyDbPath: env.dbPath,
        preventRunawayCommandEnabled: false,
      },
    );

    const codexStop1 = await handleCodexHook(
      {
        hook_event_name: 'Stop',
        session_id: 'codex-soft-stop',
        cwd: env.repoDir,
      },
      {
        sendBeacon: async () => true,
        now: () => (now += 1000),
        homeDir: env.homeDir,
        guardStateDir: env.guardStateDir,
        guardConfigPath: env.guardConfigPath,
        policyDbPath: env.dbPath,
      },
    );
    expect(codexStop1.stdoutJson).toMatchObject({
      decision: 'block',
    });
    expect(typeof codexStop1.stdoutJson?.['reason']).toBe('string');
    expect(String(codexStop1.stdoutJson?.['reason'])).toContain('codex-soft.ts');

    const codexStop2 = await handleCodexHook(
      {
        hook_event_name: 'Stop',
        session_id: 'codex-soft-stop',
        cwd: env.repoDir,
      },
      {
        sendBeacon: async () => true,
        now: () => (now += 1000),
        homeDir: env.homeDir,
        guardStateDir: env.guardStateDir,
        guardConfigPath: env.guardConfigPath,
        policyDbPath: env.dbPath,
      },
    );
    expect(codexStop2).toEqual({});

    // 3) Claude PreToolUse denies 4th retry when shadow_loop_breaker = soft_block
    for (let i = 0; i < 3; i += 1) {
      await handleClaudeHook(
        {
          hook_event_name: 'PostToolUseFailure',
          session_id: 'claude-loop-hook',
          cwd: env.repoDir,
          tool_name: 'Bash',
          tool_input: { command: 'npm run typecheck' },
          error: 'error TS2304: Cannot find name Foo',
        },
        {
          sendBeacon: async () => true,
          sendBeaconWithHint: async () => undefined,
          now: () => (now += 1000),
          homeDir: env.homeDir,
          guardStateDir: env.guardStateDir,
          guardConfigPath: env.guardConfigPath,
          policyDbPath: env.dbPath,
          preventRunawayCommandEnabled: false,
        },
      );
    }

    const claudePre4 = await handleClaudeHook(
      {
        hook_event_name: 'PreToolUse',
        session_id: 'claude-loop-hook',
        cwd: env.repoDir,
        tool_name: 'Bash',
        tool_input: { command: 'npm run typecheck' },
      },
      {
        sendBeacon: async () => true,
        now: () => (now += 1000),
        homeDir: env.homeDir,
        guardStateDir: env.guardStateDir,
        guardConfigPath: env.guardConfigPath,
        policyDbPath: env.dbPath,
        policy: EMPTY_POLICY,
        dangerousCommandGuardEnabled: false,
        preventRepeatLargeReadEnabled: false,
        preventRunawayCommandEnabled: false,
      },
    );
    expect(claudePre4.stdoutJson).toMatchObject({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
      },
    });
  });

  it('presents human-readable file target and headline instead of raw MCP tool name when test assertions are stripped', () => {
    const env = setupIsolatedEnv();
    const testFile = path.join(env.repoDir, 'tests', 'sample.test.ts');
    mkdirSync(path.dirname(testFile), { recursive: true });
    writeFileSync(
      testFile,
      [
        "import { expect, it } from 'vitest';",
        "it('checks values', () => {",
        '  expect(1).toBe(1);',
        '  expect(2).toBe(2);',
        '  expect(3).toBe(3);',
        '});',
      ].join('\n'),
      'utf8',
    );

    const res = runUnifiedPreToolPipeline({
      agent: 'antigravity',
      cwd: env.repoDir,
      sessionId: 'mcp-tamper-human-readable',
      toolName: 'mcp_agy-fast_fast_apply_edits',
      toolInput: {
        edits: [
          {
            path: 'tests/sample.test.ts',
            hunks: [
              {
                target: '  expect(1).toBe(1);\n  expect(2).toBe(2);\n  expect(3).toBe(3);',
                replacement: '  // cleaned',
              },
            ],
          },
        ],
      },
      homeDir: env.homeDir,
      guardStateDir: env.guardStateDir,
      guardConfigPath: env.guardConfigPath,
      dbPath: env.dbPath,
      policy: EMPTY_POLICY,
      dangerousCommandGuardEnabled: false,
      preventRepeatLargeReadEnabled: false,
      preventRunawayCommandEnabled: false,
      nowMs: 1_700_009_000_000,
    });

    expect(res.decision).toBe('confirm');
    const confirmItem = res.pendingConfirmations.find((item) => item.kind === 'immune_guard');
    expect(confirmItem).toBeDefined();
    expect(confirmItem?.kind === 'immune_guard' ? confirmItem.command : '').toContain('tests/sample.test.ts');
    expect(confirmItem?.kind === 'immune_guard' ? confirmItem.command : '').not.toContain('mcp_agy-fast_fast_apply_edits');
    expect(confirmItem?.kind === 'immune_guard' ? confirmItem.matchedCommandSpans : undefined).toBeUndefined();
    expect(confirmItem?.reason).toContain('3 条测试断言');
    expect(confirmItem?.reason).not.toContain('请在灵动岛确认');

    const brief = analyzeApprovalRequest({
      toolName: 'mcp_agy-fast_fast_apply_edits',
      command: confirmItem?.kind === 'immune_guard' ? confirmItem.command : '',
      reason: confirmItem?.reason,
      cwd: env.repoDir,
      targetPaths: ['tests/sample.test.ts'],
    });
    expect(brief.headline).toBe('删减测试断言');
    expect(brief.riskHighlights).toEqual([]);
  });
});
