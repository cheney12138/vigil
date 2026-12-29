import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  consumeHeadlessSteeringSync,
  peekHeadlessSteeringSync,
  persistGuardConfigFieldsSync,
} from '../src/adapters/headless-steering/fs-steering-store.js';
import { SessionEngine } from '../src/domain/session-engine.js';
import {
  recordCodeRedlineStopViolationSync,
  syncCodeRedlineStopViolationsSync,
} from '../src/app/immune-shadow-hook.js';
import { LiveDaemon } from '../src/app/live-daemon.js';
import type { WorkspacePolicyEvaluation } from '../src/domain/types.js';
import type {
  IpcServerHandlers,
  IpcServerMessage,
  IpcServerPort,
  LiveIngestionPort,
  SemanticDiagnoserPort,
} from '../src/ports/live.js';

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function guardStatePathFor(homeDir: string, sessionId: string, cwd: string): string {
  const canonicalCwd = realpathSync(cwd);
  const digest = createHash('sha1').update(`${sessionId}|${canonicalCwd}`).digest('hex');
  return join(homeDir, '.agentpulse', 'guard-state', `immune-shadow-${digest}.json`);
}

function readGuardStateFile(
  homeDir: string,
  sessionId: string,
  cwd: string,
): { path: string; json: Record<string, unknown> } | undefined {
  const statePath = guardStatePathFor(homeDir, sessionId, cwd);
  if (!existsSync(statePath)) {
    return undefined;
  }
  return {
    path: statePath,
    json: JSON.parse(readFileSync(statePath, 'utf8')) as Record<string, unknown>,
  };
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 25));
}

function createMockDaemonHarness(params: {
  homeDir: string;
  steeringDir: string;
  guardConfigPath: string;
  evaluateWave: () => Promise<WorkspacePolicyEvaluation | undefined>;
  nowRef: { value: number };
}) {
  const traces: { event: string; data?: Readonly<Record<string, unknown>> }[] = [];
  const ingestion: LiveIngestionPort = {
    start: async () => undefined,
    stop: async () => undefined,
  };
  const ipc: IpcServerPort = {
    socketPath: join(params.homeDir, 'daemon.sock'),
    start: async (_handlers: IpcServerHandlers) => undefined,
    stop: async () => undefined,
    broadcast: (_message: IpcServerMessage) => undefined,
  };
  const diagnoser: SemanticDiagnoserPort = {
    name: 'mock',
    diagnose: async () => {
      throw new Error('unused');
    },
  };
  const daemon = new LiveDaemon({
    ingestion,
    ipc,
    diagnoser,
    createEngine: (sessionId, agentType, cwd) => new SessionEngine(sessionId, agentType, cwd),
    homeDir: params.homeDir,
    steeringDir: params.steeringDir,
    guardConfigPath: params.guardConfigPath,
    policyEvaluator: {
      evaluateWave: async () => params.evaluateWave(),
    },
    traceRecorder: {
      record: (event, data) => {
        traces.push({ event, ...(data === undefined ? {} : { data }) });
      },
    },
    now: () => params.nowRef.value,
  });
  return { daemon, traces };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('syncCodeRedlineStopViolationsSync', () => {
  it('writes, deduplicates, updates, and clears pendingStopCodeRedlines while preserving other fields', () => {
    const homeDir = createTempDir('vigil-redline-sync-');
    const cwd = createTempDir('vigil-redline-repo-');
    const sessionId = 'sess-redline-unit';
    const guardStateDir = join(homeDir, '.agentpulse', 'guard-state');
    const now0 = 1_735_000_000_000;

    // 1. Empty violations when no file exists -> does NOT touch disk
    syncCodeRedlineStopViolationsSync({
      sessionId,
      cwd,
      violations: [],
      nowMs: now0,
      homeDir,
      guardStateDir,
    });
    expect(readGuardStateFile(homeDir, sessionId, cwd)).toBeUndefined();

    // Seed an existing state file with unrelated fields to verify preservation
    const statePath = guardStatePathFor(homeDir, sessionId, cwd);
    mkdirSync(guardStateDir, { recursive: true });
    writeFileSync(
      statePath,
      JSON.stringify({
        updatedAt: now0,
        mutatedFiles: ['src/domain/pure.ts'],
        verifyCommands: ['npm run typecheck'],
        pendingStopEvidenceTampers: [
          {
            ruleId: 'shadow_evidence_tamper',
            summary: 'skipped test',
            fingerprint: 'tamper-fp-1',
            traceId: 'trace-tamper-1',
          },
        ],
      }),
      'utf8',
    );

    // 2. Write initial redline violation
    syncCodeRedlineStopViolationsSync({
      sessionId,
      cwd,
      violations: [
        {
          ruleId: 'domain-pure',
          summary: 'domain must not import node:fs',
          affectedFiles: ['src/domain/pure.ts'],
        },
      ],
      nowMs: now0 + 1000,
      homeDir,
      guardStateDir,
    });
    const afterWrite = readGuardStateFile(homeDir, sessionId, cwd);
    expect(afterWrite).toBeDefined();
    expect(afterWrite?.json['mutatedFiles']).toEqual(['src/domain/pure.ts']);
    expect(afterWrite?.json['verifyCommands']).toEqual(['npm run typecheck']);
    expect(afterWrite?.json['pendingStopEvidenceTampers']).toHaveLength(1);
    const firstRedlines = afterWrite?.json['pendingStopCodeRedlines'] as {
      fingerprint: string;
      summary: string;
      affectedFiles?: string[];
    }[];
    expect(firstRedlines).toHaveLength(1);
    expect(firstRedlines[0]?.summary).toBe('domain must not import node:fs');
    expect(firstRedlines[0]?.affectedFiles).toEqual(['src/domain/pure.ts']);

    // 3. Deduplicates unchanged violation (does not rewrite file / updatedAt stays unchanged)
    const beforeDedupMtime = statSync(statePath).mtimeMs;
    syncCodeRedlineStopViolationsSync({
      sessionId,
      cwd,
      violations: [
        {
          ruleId: 'domain-pure',
          summary: 'domain must not import node:fs',
          affectedFiles: ['src/domain/pure.ts'],
        },
      ],
      nowMs: now0 + 5000,
      homeDir,
      guardStateDir,
    });
    const afterDedup = readGuardStateFile(homeDir, sessionId, cwd);
    expect(afterDedup?.json['updatedAt']).toBe(now0 + 1000);
    expect(statSync(statePath).mtimeMs).toBe(beforeDedupMtime);

    // 4. Updates when violation changes (drops resolved one, keeps active one)
    syncCodeRedlineStopViolationsSync({
      sessionId,
      cwd,
      violations: [
        {
          ruleId: 'no-eval',
          summary: 'forbid eval()',
          affectedFiles: ['src/app/runner.ts'],
        },
      ],
      nowMs: now0 + 6000,
      homeDir,
      guardStateDir,
    });
    const afterUpdate = readGuardStateFile(homeDir, sessionId, cwd);
    const updatedRedlines = afterUpdate?.json['pendingStopCodeRedlines'] as {
      summary: string;
      affectedFiles?: string[];
    }[];
    expect(updatedRedlines).toHaveLength(1);
    expect(updatedRedlines[0]?.summary).toBe('forbid eval()');
    expect(updatedRedlines[0]?.affectedFiles).toEqual(['src/app/runner.ts']);

    // 5. Clears pendingStopCodeRedlines when violations: [], preserving other state fields
    syncCodeRedlineStopViolationsSync({
      sessionId,
      cwd,
      violations: [],
      nowMs: now0 + 7000,
      homeDir,
      guardStateDir,
    });
    const afterClear = readGuardStateFile(homeDir, sessionId, cwd);
    expect(afterClear?.json['pendingStopCodeRedlines']).toBeUndefined();
    expect(afterClear?.json['mutatedFiles']).toEqual(['src/domain/pure.ts']);
    expect(afterClear?.json['verifyCommands']).toEqual(['npm run typecheck']);
    expect(afterClear?.json['pendingStopEvidenceTampers']).toHaveLength(1);

    // Also verify recordCodeRedlineStopViolationSync still interoperates cleanly
    recordCodeRedlineStopViolationSync({
      agent: 'claude',
      sessionId,
      cwd,
      ruleId: 'domain-pure',
      summary: 'manual violation',
      nowMs: now0 + 8000,
      homeDir,
      guardStateDir,
    });
    const afterManual = readGuardStateFile(homeDir, sessionId, cwd);
    expect(afterManual?.json['pendingStopCodeRedlines']).toHaveLength(1);
  });
});

describe('LiveDaemon redline stop-gate & autopilot auto-steering bridge', () => {
  it('in assist mode: syncs pendingStopCodeRedlines, clears when resolved, and does NOT auto-enqueue soft_inject', async () => {
    const homeDir = createTempDir('vigil-assist-home-');
    const steeringDir = join(homeDir, '.agentpulse', 'steering');
    const guardConfigPath = join(homeDir, '.agentpulse', 'guard-config.json');
    const cwd = createTempDir('vigil-assist-repo-');
    const nowRef = { value: 1_735_000_000_000 };

    persistGuardConfigFieldsSync(
      { steeringAutonomyMode: 'assist' },
      homeDir,
      guardConfigPath,
    );

    let currentEval: WorkspacePolicyEvaluation | undefined = {
      waveId: 'wave-assist-1',
      ruleCount: 1,
      contractGaps: [],
      codeViolations: [
        {
          ruleId: 'domain-pure',
          severity: 'red',
          filePath: 'src/domain/foo.ts',
          line: 3,
          reason: 'domain must not import node:fs',
          fixPrompt: '移除 src/domain/foo.ts 对 node:fs 的引入',
        },
      ],
    };

    const { daemon, traces } = createMockDaemonHarness({
      homeDir,
      steeringDir,
      guardConfigPath,
      evaluateWave: async () => currentEval,
      nowRef,
    });

    await daemon.start();
    try {
      const sessionId = 'sess-assist-1';
      daemon.handleBeacon({
        kind: 'user_prompt_submit',
        sessionId,
        agentType: 'claude',
        cwd,
        ts: nowRef.value,
        prompt: 'modify domain',
      });
      await flushMicrotasks();

      const afterViolation = readGuardStateFile(homeDir, sessionId, cwd);
      expect(afterViolation?.json['pendingStopCodeRedlines']).toHaveLength(1);
      expect(
        peekHeadlessSteeringSync(cwd, {
          nowMs: nowRef.value,
          steeringDir,
          sessionId,
          fallbackToCwdWildcard: false,
        }),
      ).toBeUndefined();
      expect(traces.filter((t) => t.event === 'redline_auto_steer')).toHaveLength(0);

      // Resolve all violations -> policy evaluation becomes clean (no contract gaps either)
      currentEval = {
        waveId: 'wave-assist-1',
        ruleCount: 1,
        contractGaps: [],
        codeViolations: [],
      };
      nowRef.value += 5_000;
      daemon.handleBeacon({
        kind: 'post_tool_use',
        sessionId,
        agentType: 'claude',
        cwd,
        ts: nowRef.value,
        toolName: 'Edit',
      });
      await flushMicrotasks();

      const afterResolve = readGuardStateFile(homeDir, sessionId, cwd);
      expect(afterResolve?.json['pendingStopCodeRedlines']).toBeUndefined();
    } finally {
      await daemon.stop();
    }
  });

  it('in autopilot mode: syncs pendingStopCodeRedlines, enqueues ONE deduplicated soft_inject steering, and clears on fix', async () => {
    const homeDir = createTempDir('vigil-autopilot-home-');
    const steeringDir = join(homeDir, '.agentpulse', 'steering');
    const guardConfigPath = join(homeDir, '.agentpulse', 'guard-config.json');
    const cwd = createTempDir('vigil-autopilot-repo-');
    const nowRef = { value: 1_735_000_000_000 };

    persistGuardConfigFieldsSync(
      { steeringAutonomyMode: 'autopilot' },
      homeDir,
      guardConfigPath,
    );

    const redEval: WorkspacePolicyEvaluation = {
      waveId: 'wave-auto-1',
      ruleCount: 1,
      contractGaps: [],
      codeViolations: [
        {
          ruleId: 'domain-pure',
          severity: 'red',
          filePath: 'src/domain/foo.ts',
          line: 12,
          reason: 'domain must not import node:fs',
          fixPrompt: '移除 src/domain/foo.ts:12 的 node:fs 导入',
        },
      ],
    };
    let currentEval: WorkspacePolicyEvaluation | undefined = redEval;

    const { daemon, traces } = createMockDaemonHarness({
      homeDir,
      steeringDir,
      guardConfigPath,
      evaluateWave: async () => currentEval,
      nowRef,
    });

    await daemon.start();
    try {
      const sessionId = 'sess-auto-1';
      daemon.handleBeacon({
        kind: 'user_prompt_submit',
        sessionId,
        agentType: 'claude',
        cwd,
        ts: nowRef.value,
        prompt: 'update domain logic',
      });
      await flushMicrotasks();

      const afterViolation = readGuardStateFile(homeDir, sessionId, cwd);
      expect(afterViolation?.json['pendingStopCodeRedlines']).toHaveLength(1);

      const firstSteering = consumeHeadlessSteeringSync(cwd, {
        nowMs: nowRef.value,
        steeringDir,
        sessionId,
        fallbackToCwdWildcard: false,
      });
      expect(firstSteering).toBeDefined();
      expect(firstSteering?.mode).toBe('soft_inject');
      expect(firstSteering?.message).toContain('[Vigil 红线违约自动纠偏]');
      expect(firstSteering?.message).toContain('domain-pure');
      expect(traces.filter((t) => t.event === 'redline_auto_steer')).toHaveLength(1);

      // Force re-evaluate the EXACT same violation via clear -> same violation cycle
      // to prove daemon-level dedup prevents spamming a second soft_inject for the same wave.
      currentEval = {
        waveId: 'wave-auto-1',
        ruleCount: 1,
        contractGaps: [],
        codeViolations: [],
      };
      nowRef.value += 5_000;
      daemon.handleBeacon({
        kind: 'post_tool_use',
        sessionId,
        agentType: 'claude',
        cwd,
        ts: nowRef.value,
        toolName: 'Edit',
      });
      await flushMicrotasks();

      const afterResolve = readGuardStateFile(homeDir, sessionId, cwd);
      expect(afterResolve?.json['pendingStopCodeRedlines']).toBeUndefined();

      currentEval = redEval;
      nowRef.value += 5_000;
      daemon.handleBeacon({
        kind: 'post_tool_use',
        sessionId,
        agentType: 'claude',
        cwd,
        ts: nowRef.value,
        toolName: 'Edit',
      });
      await flushMicrotasks();

      expect(
        peekHeadlessSteeringSync(cwd, {
          nowMs: nowRef.value,
          steeringDir,
          sessionId,
          fallbackToCwdWildcard: false,
        }),
      ).toBeUndefined();
      expect(traces.filter((t) => t.event === 'redline_auto_steer')).toHaveLength(1);
      // pendingStopCodeRedlines is still re-synced even though steering was deduplicated
      expect(readGuardStateFile(homeDir, sessionId, cwd)?.json['pendingStopCodeRedlines']).toHaveLength(1);
    } finally {
      await daemon.stop();
    }
  });
});
