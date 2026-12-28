import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { persistGuardConfigFieldsSync } from '../../src/adapters/headless-steering/fs-steering-store.js';
import {
  recordImmuneShadowUserPromptHook,
  runImmuneShadowPostToolHook,
  runImmuneShadowStopHook,
  syncChecklistLedgerToGuardStateSync,
  waiveChecklistInGuardStateSync,
} from '../../src/app/immune-shadow-hook.js';
import { applyChecklistUpdate, isChecklistLedgerStaleForTurn } from '../../src/domain/checklist-ledger.js';
import registerPiBeacon from '../../extensions/pi/agent-pulse-beacon.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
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

describe('Checklist Completion Gate · Stop Hook & Pi Extension Integration', () => {
  it('defaults to shadow mode (records trace without blocking) and blocks once in soft_block mode with deadlock freedom', () => {
    const dir = makeTempDir('vigil-cl-hook-');
    const guardConfigPath = join(dir, 'guard-config.json');
    const guardStateDir = join(dir, 'guard-state');
    const dbPath = join(dir, 'trace.db');
    const baseOpts = {
      agent: 'claude-code',
      sessionId: 'sess-claude-1',
      cwd: dir,
      homeDir: dir,
      guardStateDir,
      guardConfigPath,
      dbPath,
    };

    // 1. Default shadow mode: TodoWrite declares 3 items, only 2 done -> Stop records shadow trace, does NOT block
    runImmuneShadowPostToolHook({
      ...baseOpts,
      toolName: 'TodoWrite',
      toolInput: {
        todos: [
          { content: '修改接口', status: 'completed' },
          { content: '补齐单测', status: 'completed' },
          { content: '更新文档', status: 'pending' },
        ],
      },
      isError: false,
      nowMs: 1_798_000_001_000,
    });

    const shadowStop = runImmuneShadowStopHook({
      ...baseOpts,
      nowMs: 1_798_000_002_000,
    });
    expect(shadowStop).not.toBeNull();
    expect(shadowStop?.ruleId).toBe('shadow_checklist_incomplete');
    expect(shadowStop?.mode).toBe('shadow');
    expect(shadowStop?.softBlock).toBeUndefined();

    // 2. Enable soft_block -> 1st Stop blocks with missing item, 2nd Stop MUST allow (deadlock freedom)
    persistGuardConfigFieldsSync(
      { immuneRuleModes: { shadow_checklist_incomplete: 'soft_block' } },
      dir,
      guardConfigPath,
    );

    const firstBlock = runImmuneShadowStopHook({
      ...baseOpts,
      nowMs: 1_798_000_003_000,
    });
    expect(firstBlock?.softBlock?.action).toBe('stop_block');
    expect(firstBlock?.softBlock?.ruleId).toBe('shadow_checklist_incomplete');
    expect(firstBlock?.softBlock?.feedbackPrompt).toContain('更新文档');

    // 2nd Stop without progress MUST allow
    const secondStop = runImmuneShadowStopHook({
      ...baseOpts,
      nowMs: 1_798_000_004_000,
    });
    expect(secondStop?.softBlock).toBeUndefined();
  });

  it('merges checklist_incomplete and unverified_stop into a single stop_block prompt when both fire', () => {
    const dir = makeTempDir('vigil-cl-merge-');
    const guardConfigPath = join(dir, 'guard-config.json');
    const guardStateDir = join(dir, 'guard-state');
    const dbPath = join(dir, 'trace.db');
    persistGuardConfigFieldsSync(
      {
        immuneRuleModes: {
          shadow_checklist_incomplete: 'soft_block',
          shadow_unverified_stop: 'soft_block',
        },
      },
      dir,
      guardConfigPath,
    );

    const baseOpts = {
      agent: 'codex',
      sessionId: 'sess-merge-1',
      cwd: dir,
      homeDir: dir,
      guardStateDir,
      guardConfigPath,
      dbPath,
    };

    runImmuneShadowPostToolHook({
      ...baseOpts,
      toolName: 'update_plan',
      toolInput: {
        plan: [
          { step: '改写逻辑', status: 'completed' },
          { step: '验证测试', status: 'pending' },
        ],
      },
      isError: false,
      nowMs: 1_798_000_010_000,
    });
    runImmuneShadowPostToolHook({
      ...baseOpts,
      toolName: 'edit_file',
      toolInput: { file_path: join(dir, 'src/demo.ts') },
      isError: false,
      nowMs: 1_798_000_011_000,
    });

    const mergedStop = runImmuneShadowStopHook({
      ...baseOpts,
      nowMs: 1_798_000_012_000,
    });
    expect(mergedStop?.softBlock?.action).toBe('stop_block');
    expect(mergedStop?.softBlock?.feedbackPrompt).toContain('shadow_checklist_incomplete');
    expect(mergedStop?.softBlock?.feedbackPrompt).toContain('shadow_unverified_stop');
    expect(mergedStop?.softBlock?.feedbackPrompt).toContain('验证测试');
  });

  it('supports Daemon mirror sync + user waive immediately unblocking Stop hook, and respects user abort', () => {
    const dir = makeTempDir('vigil-cl-waive-');
    const guardConfigPath = join(dir, 'guard-config.json');
    const guardStateDir = join(dir, 'guard-state');
    const dbPath = join(dir, 'trace.db');
    persistGuardConfigFieldsSync(
      { immuneRuleModes: { shadow_checklist_incomplete: 'soft_block' } },
      dir,
      guardConfigPath,
    );

    const ledger = applyChecklistUpdate({
      steps: [
        { title: '步骤 1', status: 'done' },
        { title: '步骤 2', status: 'pending' },
      ],
      turnIndex: 1,
      nowMs: 1_798_000_020_000,
      sourceTool: 'update_plan',
    });

    // Daemon mirrors Codex update_plan to guard-state even if Codex skips PostToolUse
    syncChecklistLedgerToGuardStateSync({
      sessionId: 'sess-codex-mirror',
      cwd: dir,
      ledger,
      turnIndex: 1,
      nowMs: 1_798_000_020_500,
      homeDir: dir,
      guardStateDir,
    });

    // User abort MUST NOT trigger stop_block
    const abortedStop = runImmuneShadowStopHook({
      agent: 'codex',
      sessionId: 'sess-codex-mirror',
      cwd: dir,
      isUserAborted: true,
      nowMs: 1_798_000_021_000,
      homeDir: dir,
      guardStateDir,
      guardConfigPath,
      dbPath,
    });
    expect(abortedStop).toBeNull();

    // User interrupt advances turn index without wiping unresolved checklist
    recordImmuneShadowUserPromptHook({
      sessionId: 'sess-codex-mirror',
      cwd: dir,
      nowMs: 1_798_000_022_000,
      homeDir: dir,
      guardStateDir,
    });

    // User clicks "忽略" from Dynamic Island -> Stop immediately allows!
    waiveChecklistInGuardStateSync({
      sessionId: 'sess-codex-mirror',
      cwd: dir,
      waiveAll: true,
      nowMs: 1_798_000_023_000,
      homeDir: dir,
      guardStateDir,
    });

    const waivedStop = runImmuneShadowStopHook({
      agent: 'codex',
      sessionId: 'sess-codex-mirror',
      cwd: dir,
      nowMs: 1_798_000_024_000,
      homeDir: dir,
      guardStateDir,
      guardConfigPath,
      dbPath,
    });
    expect(waivedStop).toBeNull();
  });

  it('triggers Pi extension follow-up once on non-aborted agent_end when soft_block is enabled', async () => {
    const dir = makeTempDir('vigil-cl-pi-');
    const guardConfigPath = join(dir, 'guard-config.json');
    persistGuardConfigFieldsSync(
      { immuneRuleModes: { shadow_checklist_incomplete: 'soft_block' } },
      dir,
      guardConfigPath,
    );

    const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
    let updateStepsTool:
      | { execute: (id: string, params: unknown, sig: unknown, upd: unknown, ctx: unknown) => Promise<unknown> }
      | undefined;
    const sentMessages: Array<{ msg: { customType?: string; content?: string }; opts?: unknown }> = [];

    registerPiBeacon(
      {
        on: (name: string, fn: (event: unknown, ctx: unknown) => unknown) => {
          handlers.set(name, fn);
        },
        registerTool: (def: {
          name: string;
          execute: (id: string, params: unknown, sig: unknown, upd: unknown, ctx: unknown) => Promise<unknown>;
        }) => {
          if (def.name === 'update_steps') {
            updateStepsTool = def;
          }
        },
        sendMessage: (msg: { customType?: string; content?: string }, opts?: unknown) => {
          sentMessages.push({ msg, opts });
        },
      },
      {
        homeDir: dir,
        guardConfigPath,
        socketPath: join(dir, 'nonexistent.sock'),
        steeringPollIntervalMs: 0,
      },
    );

    const ctx = {
      cwd: dir,
      sessionManager: {
        getSessionId: () => 'pi-sess-1',
        getCwd: () => dir,
      },
    };

    expect(updateStepsTool).toBeDefined();
    await updateStepsTool!.execute(
      'tc-1',
      {
        steps: [
          { title: '实现主逻辑', status: 'done' },
          { title: '运行单测验证', status: 'pending' },
        ],
      },
      undefined,
      undefined,
      ctx,
    );

    // 1st agent_end triggers follow-up message once
    handlers.get('agent_end')?.({ aborted: false }, ctx);
    expect(sentMessages).toHaveLength(1);
    expect(sentMessages[0]?.msg.customType).toBe('vigil-checklist-gate');
    expect(sentMessages[0]?.msg.content).toContain('运行单测验证');

    // 2nd agent_end does NOT loop (deadlock freedom cap = 1)
    handlers.get('agent_end')?.({ aborted: false }, ctx);
    expect(sentMessages).toHaveLength(1);
  });

  it('isChecklistLedgerStaleForTurn prevents settled checklists and cross-restart turnIndex resets from bleeding onto newer turns', () => {
    const t0 = 1_798_420_000_000;
    const settledLedger = applyChecklistUpdate({
      steps: [
        { title: '优化 macOS Pin 父单子节点展示逻辑', status: 'done' },
        { title: '补齐 Daemon Pin 聚焦与子树刷新', status: 'done' },
      ],
      turnIndex: 40,
      nowMs: t0,
      sourceTool: 'update_steps',
      factId: 'f-1',
    });

    // 1) Daemon restarted: local turnIndex reset to 2 (< lastPlanTurnIndex 40), 2h45m later -> MUST be stale
    expect(
      isChecklistLedgerStaleForTurn(settledLedger, {
        currentTurnIndex: 2,
        referenceTsMs: t0 + 165 * 60 * 1000,
        hasOwnPlanSteps: false,
      }),
    ).toBe(true);

    // 2) Same session, no restart: 100%-settled 4/4 checklist from turn 40 MUST NOT bleed onto turn 41 even 10s later
    expect(
      isChecklistLedgerStaleForTurn(settledLedger, {
        currentTurnIndex: 41,
        referenceTsMs: t0 + 10_000,
        hasOwnPlanSteps: false,
      }),
    ).toBe(true);

    // 3) Same turn (turn 40, started before steps finished) -> NOT stale
    expect(
      isChecklistLedgerStaleForTurn(settledLedger, {
        currentTurnIndex: 40,
        referenceTsMs: t0 - 5_000,
        hasOwnPlanSteps: false,
      }),
    ).toBe(false);

    // 4) Unsettled checklist (1/2 pending): still carries over to next turn within age & gap window
    const unsettledLedger = applyChecklistUpdate({
      steps: [
        { title: '步骤 1', status: 'done' },
        { title: '步骤 2', status: 'pending' },
      ],
      turnIndex: 40,
      nowMs: t0,
      sourceTool: 'update_steps',
      factId: 'f-2',
    });
    expect(
      isChecklistLedgerStaleForTurn(unsettledLedger, {
        currentTurnIndex: 41,
        referenceTsMs: t0 + 2 * 60 * 1000,
        hasOwnPlanSteps: false,
      }),
    ).toBe(false);

    // 5) Unsettled checklist across daemon restart after > maxAgeMs -> MUST be stale even when currentTurnIndex < lastPlanTurnIndex
    expect(
      isChecklistLedgerStaleForTurn(unsettledLedger, {
        currentTurnIndex: 1,
        referenceTsMs: t0 + 45 * 60 * 1000,
        hasOwnPlanSteps: false,
      }),
    ).toBe(true);
  });
});
