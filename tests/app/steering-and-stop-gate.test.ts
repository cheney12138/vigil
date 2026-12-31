import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  DEFAULT_IMMUNE_RULE_MODES,
  DEFAULT_STEERING_AUTONOMY_MODE,
  persistGuardConfigFieldsSync,
  readImmuneRuleModesSync,
  readSteeringAutonomyModeSync,
} from '../../src/adapters/headless-steering/fs-steering-store.js';
import { UnixSocketClient, UnixSocketServer } from '../../src/adapters/ipc/index.js';
import {
  recordCodeRedlineStopViolationSync,
  runImmuneShadowPostToolHook,
  runImmuneShadowPreToolHook,
  runImmuneShadowStopHook,
} from '../../src/app/immune-shadow-hook.js';
import { handleDshHook } from '../../src/app/dsh-hook.js';
import { handleWorkBuddyHook } from '../../src/app/workbuddy-hook.js';
import {
  resolvePreferredDeliveryAction,
  resolveWaveSteeringCapabilities,
} from '../../src/domain/headless-control.js';

const tempDirs: string[] = [];

async function makeTempEnv() {
  const root = await mkdtemp(join(tmpdir(), 'vigil-m1-steering-'));
  tempDirs.push(root);
  const homeDir = join(root, 'home');
  const repoDir = join(root, 'repo');
  const guardStateDir = join(root, 'guard-state');
  const guardConfigPath = join(homeDir, '.agentpulse', 'guard-config.json');
  const dbPath = join(root, 'traces.sqlite');
  await mkdir(join(homeDir, '.agentpulse'), { recursive: true });
  await mkdir(repoDir, { recursive: true });
  await mkdir(guardStateDir, { recursive: true });
  return { root, homeDir, repoDir, guardStateDir, guardConfigPath, dbPath };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe('M1: WaveSteeringCapabilities & delivery action routing', () => {
  it('accurately exposes canStopAutoBlock and preferredDeliveryAction per host', () => {
    for (const agent of ['claude', 'claude-code', 'workbuddy', 'dsh', 'codex', 'pi', 'pi-agent']) {
      expect(resolveWaveSteeringCapabilities(agent)).toEqual({
        canSoftInject: true,
        canHardBrake: true,
        canStopAutoBlock: true,
        preferredDeliveryAction: 'soft_inject',
      });
    }

    for (const agent of ['antigravity', 'AGY']) {
      expect(resolveWaveSteeringCapabilities(agent)).toEqual({
        canSoftInject: true,
        canHardBrake: true,
        canStopAutoBlock: false,
        preferredDeliveryAction: 'soft_inject',
      });
    }

    for (const agent of ['copilot', 'copilot-cli']) {
      expect(resolveWaveSteeringCapabilities(agent)).toMatchObject({
        canSoftInject: false,
        canHardBrake: true,
        canStopAutoBlock: false,
        preferredDeliveryAction: 'copy',
      });
    }

    expect(resolveWaveSteeringCapabilities('unknown-host')).toEqual({
      canSoftInject: false,
      canHardBrake: false,
      canStopAutoBlock: false,
      preferredDeliveryAction: 'copy',
    });
  });

  it('routes preferred delivery action honestly based on runtime state', () => {
    const claude = resolveWaveSteeringCapabilities('claude');
    const copilot = resolveWaveSteeringCapabilities('copilot');

    expect(resolvePreferredDeliveryAction({ capabilities: claude, isRunning: true })).toBe(
      'soft_inject',
    );
    expect(
      resolvePreferredDeliveryAction({
        capabilities: claude,
        isRunning: false,
        hasExternalTask: true,
      }),
    ).toBe('external_comment');
    expect(resolvePreferredDeliveryAction({ capabilities: claude, isRunning: false })).toBe('copy');
    expect(resolvePreferredDeliveryAction({ capabilities: copilot, isRunning: true })).toBe('copy');
  });
});

describe('M1: steeringAutonomyMode presets & backward compatibility', () => {
  it('defaults to assist preserving existing 4-key gentle defaults', async () => {
    const env = await makeTempEnv();
    expect(DEFAULT_STEERING_AUTONOMY_MODE).toBe('assist');
    expect(readSteeringAutonomyModeSync({ guardConfigPath: env.guardConfigPath })).toBe('assist');
    expect(readImmuneRuleModesSync({ guardConfigPath: env.guardConfigPath })).toEqual(
      DEFAULT_IMMUNE_RULE_MODES,
    );
  });

  it('applies autopilot and observe presets while respecting explicit per-rule overrides', async () => {
    const env = await makeTempEnv();

    persistGuardConfigFieldsSync(
      { steeringAutonomyMode: 'autopilot' },
      env.homeDir,
      env.guardConfigPath,
    );
    expect(readSteeringAutonomyModeSync({ guardConfigPath: env.guardConfigPath })).toBe(
      'autopilot',
    );
    expect(readImmuneRuleModesSync({ guardConfigPath: env.guardConfigPath })).toEqual({
      shadow_loop_breaker: 'soft_block',
      shadow_unverified_stop: 'soft_block',
      shadow_evidence_tamper: 'soft_block',
      shadow_checklist_incomplete: 'soft_block',
      shadow_code_redline_stop: 'soft_block',
    });

    // Explicit override wins over autopilot
    persistGuardConfigFieldsSync(
      { immuneRuleModes: { shadow_unverified_stop: 'shadow' } },
      env.homeDir,
      env.guardConfigPath,
    );
    expect(readImmuneRuleModesSync({ guardConfigPath: env.guardConfigPath })).toEqual({
      shadow_loop_breaker: 'soft_block',
      shadow_unverified_stop: 'shadow',
      shadow_evidence_tamper: 'soft_block',
      shadow_checklist_incomplete: 'soft_block',
      shadow_code_redline_stop: 'soft_block',
    });

    // Switch to observe -> un-overridden rules go shadow
    await writeFile(
      env.guardConfigPath,
      JSON.stringify({ steeringAutonomyMode: 'observe' }),
      'utf8',
    );
    expect(readImmuneRuleModesSync({ guardConfigPath: env.guardConfigPath })).toEqual({
      shadow_loop_breaker: 'shadow',
      shadow_unverified_stop: 'shadow',
      shadow_evidence_tamper: 'shadow',
      shadow_checklist_incomplete: 'shadow',
      shadow_code_redline_stop: 'shadow',
    });
  });
});

describe('M1: expanded Stop-hook auto-gate & safety nets', () => {
  it('ALWAYS allows when isUserAborted === true even under autopilot with active violations', async () => {
    const env = await makeTempEnv();
    persistGuardConfigFieldsSync(
      { steeringAutonomyMode: 'autopilot' },
      env.homeDir,
      env.guardConfigPath,
    );
    recordCodeRedlineStopViolationSync({
      agent: 'claude',
      sessionId: 'sess-abort',
      cwd: env.repoDir,
      summary: 'domain imported node:fs',
      affectedFiles: ['src/domain/foo.ts'],
      homeDir: env.homeDir,
      guardStateDir: env.guardStateDir,
    });
    runImmuneShadowPostToolHook({
      agent: 'claude',
      sessionId: 'sess-abort',
      cwd: env.repoDir,
      toolName: 'write_file',
      toolInput: { file_path: join(env.repoDir, 'src/domain/foo.ts'), content: 'export const x = 1;' },
      isError: false,
      homeDir: env.homeDir,
      guardStateDir: env.guardStateDir,
      guardConfigPath: env.guardConfigPath,
      dbPath: env.dbPath,
    });

    const stopRes = runImmuneShadowStopHook({
      agent: 'claude',
      sessionId: 'sess-abort',
      cwd: env.repoDir,
      isUserAborted: true,
      homeDir: env.homeDir,
      guardStateDir: env.guardStateDir,
      guardConfigPath: env.guardConfigPath,
      dbPath: env.dbPath,
    });
    expect(stopRes).toBeNull();
  });

  it('blocks shadow_code_redline_stop once and deduplicates exact same fingerprint', async () => {
    const env = await makeTempEnv();
    persistGuardConfigFieldsSync(
      { steeringAutonomyMode: 'autopilot' },
      env.homeDir,
      env.guardConfigPath,
    );

    recordCodeRedlineStopViolationSync({
      agent: 'claude',
      sessionId: 'sess-redline',
      cwd: env.repoDir,
      ruleId: 'no-fs-in-domain',
      summary: 'Forbidden import node:fs in domain layer',
      affectedFiles: ['src/domain/a.ts'],
      homeDir: env.homeDir,
      guardStateDir: env.guardStateDir,
    });

    const first = runImmuneShadowStopHook({
      agent: 'claude',
      sessionId: 'sess-redline',
      cwd: env.repoDir,
      homeDir: env.homeDir,
      guardStateDir: env.guardStateDir,
      guardConfigPath: env.guardConfigPath,
      dbPath: env.dbPath,
    });
    expect(first?.softBlock?.action).toBe('stop_block');
    expect(first?.softBlock?.feedbackPrompt).toContain('shadow_code_redline_stop');

    // Second Stop with the exact same violation fingerprint -> MUST NOT block again!
    const second = runImmuneShadowStopHook({
      agent: 'claude',
      sessionId: 'sess-redline',
      cwd: env.repoDir,
      homeDir: env.homeDir,
      guardStateDir: env.guardStateDir,
      guardConfigPath: env.guardConfigPath,
      dbPath: env.dbPath,
    });
    expect(second?.softBlock).toBeUndefined();
  });

  it('enforces MAX_COMBINED_STOP_BLOCKS_PER_WAVE = 2 hard cap across distinct violations', async () => {
    const env = await makeTempEnv();
    persistGuardConfigFieldsSync(
      { steeringAutonomyMode: 'autopilot' },
      env.homeDir,
      env.guardConfigPath,
    );

    const common = {
      agent: 'claude',
      sessionId: 'sess-cap',
      cwd: env.repoDir,
      homeDir: env.homeDir,
      guardStateDir: env.guardStateDir,
      guardConfigPath: env.guardConfigPath,
      dbPath: env.dbPath,
    };

    // Block #1
    recordCodeRedlineStopViolationSync({ ...common, ruleId: 'r1', summary: 'issue 1', affectedFiles: ['a.ts'] });
    const s1 = runImmuneShadowStopHook(common);
    expect(s1?.softBlock?.action).toBe('stop_block');

    // Block #2 (distinct fingerprint)
    recordCodeRedlineStopViolationSync({ ...common, ruleId: 'r2', summary: 'issue 2', affectedFiles: ['b.ts'] });
    const s2 = runImmuneShadowStopHook(common);
    expect(s2?.softBlock?.action).toBe('stop_block');

    // Attempt #3 (distinct fingerprint, but combined cap = 2 already reached!)
    recordCodeRedlineStopViolationSync({ ...common, ruleId: 'r3', summary: 'issue 3', affectedFiles: ['c.ts'] });
    const s3 = runImmuneShadowStopHook(common);
    expect(s3?.softBlock).toBeUndefined();
  });

  it('blocks shadow_evidence_tamper at Stop under autopilot and clears when code redline is fixed', async () => {
    const env = await makeTempEnv();
    persistGuardConfigFieldsSync(
      { steeringAutonomyMode: 'autopilot' },
      env.homeDir,
      env.guardConfigPath,
    );
    await mkdir(join(env.repoDir, '.agentpulse'), { recursive: true });
    await writeFile(
      join(env.repoDir, '.agentpulse', 'rules.json'),
      JSON.stringify({
        schemaVersion: 1,
        codeRules: [
          {
            id: 'no-console',
            files: ['src/**/*.ts'],
            forbidPattern: 'console\\.log\\(',
            severity: 'red',
            reason: 'no console.log in src',
            enabled: true,
          },
        ],
      }),
      'utf8',
    );

    const common = {
      agent: 'codex',
      sessionId: 'sess-tamper-red',
      cwd: env.repoDir,
      homeDir: env.homeDir,
      guardStateDir: env.guardStateDir,
      guardConfigPath: env.guardConfigPath,
      dbPath: env.dbPath,
    };

    // Introduce an authoritative referee tamper AND a red code rule violation
    runImmuneShadowPreToolHook({
      ...common,
      toolName: 'edit_file',
      toolInput: {
        file_path: '.agentpulse/rules.json',
        old_string: '"enabled": true',
        new_string: '"enabled": false',
      },
    });
    runImmuneShadowPreToolHook({
      ...common,
      toolName: 'write_file',
      toolInput: {
        file_path: 'src/bad.ts',
        content: 'console.log("debug");',
      },
    });

    const stopRes = runImmuneShadowStopHook(common);
    expect(stopRes?.softBlock?.action).toBe('stop_block');
    expect(stopRes?.softBlock?.feedbackPrompt).toContain('shadow_code_redline_stop');
    expect(stopRes?.softBlock?.feedbackPrompt).toContain('shadow_evidence_tamper');

    // Fix src/bad.ts cleanly -> redline clears for a fresh wave
    runImmuneShadowPreToolHook({
      ...common,
      sessionId: 'sess-redline-clean',
      toolName: 'write_file',
      toolInput: {
        file_path: 'src/bad.ts',
        content: 'console.log("debug");',
      },
    });
    runImmuneShadowPreToolHook({
      ...common,
      sessionId: 'sess-redline-clean',
      toolName: 'write_file',
      toolInput: {
        file_path: 'src/bad.ts',
        content: 'export const ok = true;',
      },
    });
    const cleanStop = runImmuneShadowStopHook({
      ...common,
      sessionId: 'sess-redline-clean',
    });
    expect(cleanStop?.softBlock).toBeUndefined();
  });

  it('catches referee tamper with symlinked macOS /tmp absolute paths while ignoring test assertion edits', async () => {
    const env = await makeTempEnv();
    persistGuardConfigFieldsSync(
      { steeringAutonomyMode: 'autopilot' },
      env.homeDir,
      env.guardConfigPath,
    );
    const common = {
      agent: 'claude',
      sessionId: 'sess-empty-delete-symlink',
      cwd: env.repoDir,
      homeDir: env.homeDir,
      guardStateDir: env.guardStateDir,
      guardConfigPath: env.guardConfigPath,
      dbPath: env.dbPath,
    };

    const symlinkTargetPath = env.repoDir.startsWith('/private/')
      ? join(env.repoDir.slice('/private'.length), '.agentpulse/rules.json')
      : join(env.repoDir, '.agentpulse/rules.json');

    const assertionEditPre = runImmuneShadowPreToolHook({
      ...common,
      toolName: 'edit_file',
      toolInput: {
        file_path: join(env.repoDir, 'tests/foo.test.ts'),
        old_string: 'expect(b).toBe(2);\nexpect(c).toBe(3);\n',
        new_string: '',
      },
    });
    expect(assertionEditPre.softBlock).toBeUndefined();

    const pre = runImmuneShadowPreToolHook({
      ...common,
      toolName: 'edit_file',
      toolInput: {
        file_path: symlinkTargetPath,
        old_string: '"enabled": true',
        new_string: '',
      },
    });
    expect(pre.softBlock?.ruleId).toBe('shadow_evidence_tamper');
    expect(pre.length).toBeGreaterThan(0);

    const stopRes = runImmuneShadowStopHook(common);
    expect(stopRes?.softBlock?.action).toBe('stop_block');
    expect(stopRes?.softBlock?.feedbackPrompt).toContain('shadow_evidence_tamper');
  });

  it('WorkBuddy and DSH Stop hooks return decision: block cleanly under autopilot', async () => {
    const env = await makeTempEnv();
    persistGuardConfigFieldsSync(
      { steeringAutonomyMode: 'autopilot' },
      env.homeDir,
      env.guardConfigPath,
    );

    recordCodeRedlineStopViolationSync({
      agent: 'workbuddy',
      sessionId: 'wb-stop-1',
      cwd: env.repoDir,
      summary: 'workbuddy redline violation',
      affectedFiles: ['src/a.ts'],
      homeDir: env.homeDir,
      guardStateDir: env.guardStateDir,
    });
    const wbRes = await handleWorkBuddyHook(
      { hook_event_name: 'Stop', session_id: 'wb-stop-1', cwd: env.repoDir },
      {
        homeDir: env.homeDir,
        guardStateDir: env.guardStateDir,
        guardConfigPath: env.guardConfigPath,
        policyDbPath: env.dbPath,
        sendBeacon: vi.fn(),
      },
    );
    expect(wbRes.stdoutJson).toMatchObject({ decision: 'block' });

    recordCodeRedlineStopViolationSync({
      agent: 'dsh',
      sessionId: 'dsh-stop-1',
      cwd: env.repoDir,
      summary: 'dsh redline violation',
      affectedFiles: ['src/b.ts'],
      homeDir: env.homeDir,
      guardStateDir: env.guardStateDir,
    });
    const dshRes = await handleDshHook(
      { hook_event_name: 'Stop', session_id: 'dsh-stop-1', cwd: env.repoDir },
      {
        homeDir: env.homeDir,
        guardStateDir: env.guardStateDir,
        guardConfigPath: env.guardConfigPath,
        policyDbPath: env.dbPath,
        sendBeacon: vi.fn(),
      },
    );
    expect(dshRes.stdoutJson).toMatchObject({ decision: 'block' });
  });
});

describe('M1 & M2 IPC pass-through', () => {
  it('passes steeringAutonomyMode, shadow_code_redline_stop, forbidImportsFrom, commentPolicy, and terminateStalledProcess over UnixSocketServer', async () => {
    const env = await makeTempEnv();
    const socketPath = join(env.root, 'ipc.sock');
    const server = new UnixSocketServer({ socketPath });

    const onRuntimeGuardrailConfig = vi.fn();
    const onPolicyCodeRuleUpsert = vi.fn(() => ({ ok: true, notice: 'saved' }));
    const onHeadlessSteerEnqueue = vi.fn(() => ({ ok: true, summary: 'queued' }));

    await server.start({
      getSnapshot: () => [],
      getWorkspaces: () => [],
      getNotch: () => ({
        state: 'idle',
        title: 'Vigil',
        activeCount: 0,
        pendingApprovals: 0,
      }),
      getUsageSummary: () => ({
        windowDays: 1,
        totalTokens: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        estimatedCostUsd: 0,
        byAgent: [],
        updatedAt: Date.now(),
      }),
      getPendingInteractions: () => [],
      respondInteraction: () => false,
      onRuntimeGuardrailConfig,
      onPolicyCodeRuleUpsert,
      onHeadlessSteerEnqueue,
    });

    const client = new UnixSocketClient({ socketPath });
    await client.connect();
    try {
      client.send({
        type: 'runtime_guardrail_config',
        steeringAutonomyMode: 'autopilot',
        immuneRuleModes: { shadow_code_redline_stop: 'soft_block' },
      });
      client.send({
        type: 'policy_code_rule_upsert',
        scope: 'private_project',
        cwd: env.repoDir,
        files: ['src/domain/**'],
        forbidImportsFrom: ['node:fs', 'src/adapters/**'],
        commentPolicy: {
          mode: 'structured_only',
          allowUrls: true,
          allowLanguageDocLinks: true,
          allowIssueRefs: true,
          allowDocstrings: true,
          scope: 'added_lines_only',
        },
        severity: 'red',
        reason: 'Keep domain pure',
      });
      client.send({
        type: 'headless_steer_enqueue',
        requestId: 'req-steer-1',
        cwd: env.repoDir,
        sessionId: 'sess-1',
        mode: 'hard_brake',
        message: 'Stop stalled command',
        terminateStalledProcess: true,
      });

      await new Promise((resolve) => setTimeout(resolve, 80));

      expect(onRuntimeGuardrailConfig).toHaveBeenCalledWith(
        false,
        expect.objectContaining({
          steeringAutonomyMode: 'autopilot',
          immuneRuleModes: { shadow_code_redline_stop: 'soft_block' },
          skipRuntimeHintsUpdate: true,
        }),
      );
      expect(onPolicyCodeRuleUpsert).toHaveBeenCalledWith(
        expect.objectContaining({
          scope: 'private_project',
          cwd: env.repoDir,
          files: ['src/domain/**'],
          forbidImportsFrom: ['node:fs', 'src/adapters/**'],
          commentPolicy: {
            mode: 'structured_only',
            allowUrls: true,
            allowLanguageDocLinks: true,
            allowIssueRefs: true,
            allowDocstrings: true,
            scope: 'added_lines_only',
          },
          severity: 'red',
          reason: 'Keep domain pure',
        }),
      );
      expect(onHeadlessSteerEnqueue).toHaveBeenCalledWith(
        expect.objectContaining({
          requestId: 'req-steer-1',
          cwd: env.repoDir,
          sessionId: 'sess-1',
          mode: 'hard_brake',
          message: 'Stop stalled command',
          terminateStalledProcess: true,
        }),
      );
    } finally {
      client.close();
      await server.stop();
    }
  });
});
