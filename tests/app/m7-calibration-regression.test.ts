import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { UnixSocketServer } from '../../src/adapters/ipc/unix-socket-server.js';
import { createImmuneTraceStore } from '../../src/adapters/smartflow/immune-trace-store.js';
import { handleAgyPostToolUse } from '../../src/app/agy-hook.js';
import { handleCopilotHook } from '../../src/app/copilot-hook.js';
import { LiveDaemon } from '../../src/app/live-daemon.js';
import { SessionEngine } from '../../src/domain/index.js';
import type {
  L2DiagnosisRequest,
  LiveFactsBatch,
  LiveIngestionPort,
  SemanticAnnotation,
  SemanticDiagnoserPort,
} from '../../src/ports/index.js';

const tempDirs: string[] = [];
const cleanupFns: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix = 'vigil-m7-cal-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

class ControlledIngestion implements LiveIngestionPort {
  onBatch: ((batch: LiveFactsBatch) => void) | undefined;
  async start(onBatch: (batch: LiveFactsBatch) => void): Promise<void> {
    this.onBatch = onBatch;
  }
  async stop(): Promise<void> {}
}

class NoopDiagnoser implements SemanticDiagnoserPort {
  readonly name = 'noop';
  async diagnose(request: L2DiagnosisRequest): Promise<SemanticAnnotation> {
    return {
      id: `ann:${request.episode.id}`,
      targetEpisodeId: request.episode.id,
      verdict: 'uncertain',
      confidence: 'low',
      citedFactIds: [],
      verificationStatus: 'degraded_offline',
      oneLineSummary: 'noop',
      createdAt: Date.now(),
    };
  }
}

afterEach(async () => {
  while (cleanupFns.length > 0) {
    const fn = cleanupFns.pop();
    if (fn !== undefined) {
      await fn();
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('M7 hook & daemon calibration regressions', () => {
  it('propagates errorText in handleAgyPostToolUse to drive shadow_loop_breaker across 3 identical failures', () => {
    const root = makeTempDir();
    const homeDir = join(root, 'home');
    const repoDir = join(root, 'repo');
    const guardStateDir = join(root, 'guard-state');
    const policyDbPath = join(root, 'trace.db');
    let nowMs = 1_736_100_000_000;

    for (let i = 0; i < 3; i += 1) {
      nowMs += 2000;
      const res = handleAgyPostToolUse(
        {
          sessionId: 'agy-loop-1',
          cwd: repoDir,
          toolCall: {
            name: 'run_command',
            args: { CommandLine: 'npm test' },
          },
          toolResult: {
            isError: true,
            stderr: 'TypeError: Cannot read properties of undefined (reading "id")',
          },
        },
        {
          homeDir,
          guardStateDir,
          policyDbPath,
          now: () => nowMs,
        },
      );
      expect(res).toEqual({});
    }

    const store = createImmuneTraceStore({ dbPath: policyDbPath });
    const traces = store.listRecent({ sessionId: 'agy-loop-1', ruleId: 'shadow_loop_breaker' });
    expect(traces).toHaveLength(1);
    expect(traces[0]?.agent).toBe('antigravity');
    expect(traces[0]?.evidence.commandNormalized).toBe('npm test');
    expect(traces[0]?.evidence.errorFingerprint).toContain('typeerror');
  });

  it('detects non-zero Command exited with code line in handleAgyPostToolUse without explicit isError (and ignores exit code 0)', () => {
    const root = makeTempDir();
    const homeDir = join(root, 'home');
    const repoDir = join(root, 'repo');
    const guardStateDir = join(root, 'guard-state');
    const policyDbPath = join(root, 'trace.db');
    let nowMs = 1_736_100_100_000;

    // Exit code 0 must NEVER be treated as error even if output mentions error-like words
    for (let i = 0; i < 3; i += 1) {
      nowMs += 2000;
      handleAgyPostToolUse(
        {
          sessionId: 'agy-exit-0',
          cwd: repoDir,
          toolCall: {
            name: 'run_command',
            args: { CommandLine: 'npm test' },
          },
          result: 'Command exited with code 0.\nTypeError: expected mock test passed',
        },
        {
          homeDir,
          guardStateDir,
          policyDbPath,
          now: () => nowMs,
        },
      );
    }

    const store = createImmuneTraceStore({ dbPath: policyDbPath });
    expect(store.listRecent({ sessionId: 'agy-exit-0', ruleId: 'shadow_loop_breaker' })).toHaveLength(0);

    // Non-zero exit code line without explicit isError=true MUST trigger error detection & errorText extraction
    for (let i = 0; i < 3; i += 1) {
      nowMs += 2000;
      handleAgyPostToolUse(
        {
          sessionId: 'agy-exit-1',
          cwd: repoDir,
          toolCall: {
            name: 'run_command',
            args: { CommandLine: 'npm test' },
          },
          result: 'Command exited with code 1.\nTypeError: boom in handler',
        },
        {
          homeDir,
          guardStateDir,
          policyDbPath,
          now: () => nowMs,
        },
      );
    }

    const traces = store.listRecent({ sessionId: 'agy-exit-1', ruleId: 'shadow_loop_breaker' });
    expect(traces).toHaveLength(1);
    expect(traces[0]?.evidence.commandNormalized).toBe('npm test');
    expect(traces[0]?.evidence.errorFingerprint).toContain('typeerror');
  });

  it('propagates errorText in copilot-hook PostToolUse to drive shadow_loop_breaker', async () => {
    const root = makeTempDir();
    const homeDir = join(root, 'home');
    const repoDir = join(root, 'repo');
    const guardStateDir = join(root, 'guard-state');
    const policyDbPath = join(root, 'trace.db');
    let nowMs = 1_736_100_200_000;

    for (let i = 0; i < 3; i += 1) {
      nowMs += 2000;
      const res = await handleCopilotHook(
        {
          event: 'postToolUse',
          sessionId: 'cp-loop-1',
          cwd: repoDir,
          toolName: 'bash',
          toolArgs: { command: 'npm run build' },
          toolResult: {
            resultType: 'failure',
            stderr: 'SyntaxError: Unexpected token } in src/index.ts',
          },
        },
        {
          homeDir,
          guardStateDir,
          policyDbPath,
          sendBeacon: () => true,
          now: () => nowMs,
        },
      );
      expect(res).toEqual({});
    }

    const store = createImmuneTraceStore({ dbPath: policyDbPath });
    const traces = store.listRecent({ sessionId: 'cp-loop-1', ruleId: 'shadow_loop_breaker' });
    expect(traces).toHaveLength(1);
    expect(traces[0]?.agent).toBe('copilot');
    expect(traces[0]?.evidence.commandNormalized).toBe('npm run build');
    expect(traces[0]?.evidence.errorFingerprint).toContain('syntaxerror');
  });

  it('skips shadow_unverified_stop for subagent records and sweeps aged pending traces during checkStalled()', async () => {
    const dir = makeTempDir('vigil-m7-daemon-');
    const homeDir = join(dir, 'home');
    const dbPath = join(dir, 'trace.db');
    const socketPath = join(dir, 'pulse.sock');
    const store = createImmuneTraceStore({ dbPath });
    const ingestion = new ControlledIngestion();
    const ipc = new UnixSocketServer({ socketPath });

    let clock = 1_736_100_500_000;
    const daemon = new LiveDaemon({
      ingestion,
      ipc,
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      homeDir,
      immuneTraceStore: store,
      runtimeStateStore: null,
      now: () => clock,
    });

    await daemon.start();
    cleanupFns.push(async () => {
      await daemon.stop();
    });

    // Subagent record settles with unverified edit -> must NOT emit shadow_unverified_stop
    ingestion.onBatch?.({
      sessionId: 'sess-sub-worker',
      agentType: 'antigravity',
      cwd: '/workspace/demo',
      sourcePath: join(dir, 'sub.jsonl'),
      events: [
        {
          id: 'sm',
          parentId: null,
          ts: clock - 5000,
          kind: 'session_meta',
          sessionId: 'sess-sub-worker',
          cwd: '/workspace/demo',
          agentType: 'antigravity',
          parentSession: 'sess-parent-1',
          subagentType: 'research',
        },
        {
          id: 'up',
          parentId: 'sm',
          ts: clock - 4000,
          kind: 'user_prompt',
          text: 'edit helper',
        },
        {
          id: 'a1',
          parentId: 'up',
          ts: clock - 3000,
          kind: 'action_started',
          callId: 'c1',
          tool: 'edit_file',
          category: 'mutate',
          targetPath: 'src/helper.ts',
        },
        {
          id: 'a1-done',
          parentId: 'a1',
          ts: clock - 2000,
          kind: 'action_finished',
          callId: 'c1',
          tool: 'edit_file',
          isError: false,
        },
        {
          id: 'idle',
          parentId: 'a1-done',
          ts: clock - 1000,
          kind: 'lifecycle',
          state: 'idle',
        },
      ],
      warnings: [],
    });

    expect(
      store.listRecent({ sessionId: 'sess-sub-worker', ruleId: 'shadow_unverified_stop' }),
    ).toHaveLength(0);

    // Seed an active busy session with an aged pending trace (must stay pending while busy)
    ingestion.onBatch?.({
      sessionId: 'sess-busy-live',
      agentType: 'pi',
      cwd: '/workspace/demo',
      sourcePath: join(dir, 'busy.jsonl'),
      events: [
        {
          id: 'b-meta',
          parentId: null,
          ts: clock - 120_000,
          kind: 'session_meta',
          sessionId: 'sess-busy-live',
          cwd: '/workspace/demo',
          agentType: 'pi',
        },
        {
          id: 'b-think',
          parentId: 'b-meta',
          ts: clock - 1000,
          kind: 'lifecycle',
          state: 'thinking',
        },
      ],
      warnings: [],
    });

    store.record({
      traceId: 'it_daemon_busy_pending',
      timestamp: clock - 90_000,
      sessionId: 'sess-busy-live',
      agent: 'pi',
      ruleId: 'shadow_unverified_stop',
      category: 'immune_shadow',
      mode: 'shadow',
      evidence: { citedFactIds: [], summary: 'busy', affectedFiles: ['src/busy.ts'] },
      counterfactual: { status: 'pending' },
      userFeedback: 'none',
    });

    // Seed an aged orphan trace (evicted / from earlier daemon run, > 30m) -> must sweep to inconclusive
    store.record({
      traceId: 'it_daemon_orphan_aged',
      timestamp: clock - 31 * 60_000,
      sessionId: 'sess-evicted-earlier',
      agent: 'antigravity',
      ruleId: 'shadow_unverified_stop',
      category: 'immune_shadow',
      mode: 'shadow',
      evidence: { citedFactIds: [], summary: 'orphan', affectedFiles: ['src/old.ts'] },
      counterfactual: { status: 'pending' },
      userFeedback: 'none',
    });

    daemon.checkStalled();

    expect(store.getById('it_daemon_busy_pending')?.counterfactual.status).toBe('pending');
    expect(store.getById('it_daemon_orphan_aged')?.counterfactual.status).toBe('inconclusive');
  });
});
