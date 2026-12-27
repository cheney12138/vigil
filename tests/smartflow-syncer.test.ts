import { describe, expect, it, vi } from 'vitest';

import {
  SmartFlowBackgroundSyncer,
  type SmartFlowSyncSummary,
} from '../src/app/daemon/smartflow-syncer.js';
import { LiveDaemon } from '../src/app/live-daemon.js';
import { SessionEngine } from '../src/domain/index.js';
import type {
  IpcServerHandlers,
  IpcServerMessage,
  IpcServerPort,
  L2DiagnosisRequest,
  LiveFactsBatch,
  LiveIngestionPort,
  SemanticAnnotation,
  SemanticDiagnoserPort,
} from '../src/ports/index.js';

describe('SmartFlowBackgroundSyncer', () => {
  it('runs mine --json and calls onSynced when sync reports new files or invocations', async () => {
    const calls: Array<{ args: readonly string[]; timeoutMs: number }> = [];
    const onSynced = vi.fn<(summary: SmartFlowSyncSummary) => void>();
    const onError = vi.fn<(detail: string) => void>();

    const syncer = new SmartFlowBackgroundSyncer({
      lookbackDays: 14,
      syncTimeoutMs: 10_000,
      mineTimeoutMs: 20_000,
      onSynced,
      onError,
      runner: async (args, timeoutMs) => {
        calls.push({ args, timeoutMs });
        if (args[0] === 'sync') {
          return (
            '[warn] stray preamble\n' +
            JSON.stringify({
              totals: {
                syncedFiles: 3,
                newTurns: 12,
                newInvocations: 27,
              },
              byAgent: [
                { agent: 'pi', syncedFiles: 1, newInvocations: 5 },
                { agent: 'antigravity', syncedFiles: 2, newInvocations: 22 },
              ],
            })
          );
        }
        return JSON.stringify({
          discovered: {
            trap: 4,
            workflow: 2,
            correction: 1,
            total: 7,
          },
        });
      },
    });

    const summary = await syncer.runOnce();

    expect(calls).toEqual([
      { args: ['sync', '--days', '14', '--json'], timeoutMs: 10_000 },
      { args: ['mine', '--json'], timeoutMs: 20_000 },
    ]);
    expect(onError).not.toHaveBeenCalled();
    expect(onSynced).toHaveBeenCalledTimes(1);
    expect(summary).toMatchObject({
      syncedFiles: 3,
      newTurns: 12,
      newInvocations: 27,
      agySyncedFiles: 2,
      agyNewInvocations: 22,
      minedTraps: 4,
    });
    expect(onSynced).toHaveBeenCalledWith(summary);
  });

  it('skips mine and does not invoke onSynced when nothing changed', async () => {
    const calls: Array<readonly string[]> = [];
    const onSynced = vi.fn();

    const syncer = new SmartFlowBackgroundSyncer({
      onSynced,
      runner: async (args) => {
        calls.push(args);
        return JSON.stringify({
          totals: {
            syncedFiles: 0,
            newTurns: 0,
            newInvocations: 0,
          },
          byAgent: [{ agent: 'antigravity', syncedFiles: 0, newInvocations: 0 }],
        });
      },
    });

    const summary = await syncer.runOnce();

    expect(calls).toEqual([['sync', '--days', '14', '--json']]);
    expect(onSynced).not.toHaveBeenCalled();
    expect(summary).toMatchObject({
      syncedFiles: 0,
      newTurns: 0,
      newInvocations: 0,
      agySyncedFiles: 0,
      agyNewInvocations: 0,
    });
    expect(summary?.minedTraps).toBeUndefined();
  });

  it('prevents overlapping runOnce calls and routes runner errors to onError without throwing', async () => {
    let releaseFirstSync!: (value: string) => void;
    let callCount = 0;
    const onError = vi.fn<(detail: string) => void>();

    const syncer = new SmartFlowBackgroundSyncer({
      onError,
      runner: async () => {
        callCount += 1;
        if (callCount === 1) {
          return await new Promise<string>((resolve) => {
            releaseFirstSync = resolve;
          });
        }
        throw new Error('sqlite busy');
      },
    });

    const firstPromise = syncer.runOnce();
    const overlapped = await syncer.runOnce();
    expect(overlapped).toBeUndefined();
    expect(callCount).toBe(1);

    releaseFirstSync(
      JSON.stringify({
        totals: { syncedFiles: 0, newTurns: 0, newInvocations: 0 },
        byAgent: [],
      }),
    );
    await firstPromise;

    const failedResult = await syncer.runOnce();
    expect(failedResult).toBeUndefined();
    expect(callCount).toBe(2);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith('sqlite busy');
  });

  it('scheduleSettledSync coalesces bursts, enforces minCooldownMs after completion, ignores in-flight/stopped, and does not run concurrently', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-08T00:00:00.000Z'));
      let calls = 0;
      let resolveInFlight: ((value: string) => void) | undefined;

      const syncer = new SmartFlowBackgroundSyncer({
        minCooldownMs: 300_000,
        runner: async (args) => {
          if (args[0] === 'sync') {
            calls += 1;
            if (calls === 2) {
              return await new Promise<string>((resolve) => {
                resolveInFlight = resolve;
              });
            }
          }
          return JSON.stringify({
            totals: { syncedFiles: 0, newTurns: 0, newInvocations: 0 },
            byAgent: [],
          });
        },
      });

      // 1) 首次触发：无历史完成时间，按 delayMs 防抖合并多次调用
      syncer.scheduleSettledSync(60_000);
      syncer.scheduleSettledSync(1_000);
      await vi.advanceTimersByTimeAsync(59_999);
      expect(calls).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(calls).toBe(1);

      // 2) 刚刚完成同步，立刻再次触发：应按剩余冷却时间 (300_000ms) 节流
      await vi.advanceTimersByTimeAsync(10_000);
      syncer.scheduleSettledSync(60_000);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(calls).toBe(1);
      await vi.advanceTimersByTimeAsync(229_999);
      expect(calls).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(calls).toBe(2);

      // 3) inFlightPromise 进行中时调用 scheduleSettledSync，不重复排队也不并发
      syncer.scheduleSettledSync(1_000);
      resolveInFlight!(
        JSON.stringify({
          totals: { syncedFiles: 0, newTurns: 0, newInvocations: 0 },
          byAgent: [],
        }),
      );
      await vi.advanceTimersByTimeAsync(500_000);
      expect(calls).toBe(2);

      // 4) 冷却期已过，再次触发按 delayMs 正常调度
      syncer.scheduleSettledSync(1_000);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(calls).toBe(3);

      // 5) stop() 后不再调度
      syncer.stop();
      syncer.scheduleSettledSync(0);
      await vi.advanceTimersByTimeAsync(400_000);
      expect(calls).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('LiveDaemon onSessionSettled fires once per real busy->idle transition and isolates callback errors', async () => {
    class StubIngestion implements LiveIngestionPort {
      onBatch: ((batch: LiveFactsBatch) => void) | undefined;
      async start(onBatch: (batch: LiveFactsBatch) => void): Promise<void> {
        this.onBatch = onBatch;
      }
      async stop(): Promise<void> {
        this.onBatch = undefined;
      }
    }
    class StubIpc implements IpcServerPort {
      readonly socketPath = '/tmp/stub-settled.sock';
      async start(_handlers: IpcServerHandlers): Promise<void> {}
      broadcast(_message: IpcServerMessage): void {}
      async stop(): Promise<void> {}
    }
    class StubDiagnoser implements SemanticDiagnoserPort {
      readonly name = 'stub';
      async diagnose(request: L2DiagnosisRequest): Promise<SemanticAnnotation> {
        return {
          id: `stub:${request.sessionId}`,
          targetEpisodeId: request.episode.id,
          verdict: 'uncertain',
          confidence: 'low',
          citedFactIds: [],
          verificationStatus: 'degraded_offline',
          oneLineSummary: 'noop',
          createdAt: 1,
        };
      }
    }

    const settledKeys: string[] = [];
    const logs: string[] = [];
    const ingestion = new StubIngestion();
    const daemon = new LiveDaemon({
      ingestion,
      ipc: new StubIpc(),
      diagnoser: new StubDiagnoser(),
      createEngine: () => new SessionEngine(),
      onSessionSettled: (sessionKey) => {
        settledKeys.push(sessionKey);
        throw new Error('syncer boom');
      },
      onLog: (msg) => logs.push(msg),
    });
    await daemon.start();

    try {
      // 1) busy -> idle transition triggers callback once with sessionKey and catches errors
      daemon.handleBeacon({
        kind: 'user_prompt_submit',
        agentType: 'claude-code',
        sessionId: 'sess-settle-1',
        sessionPath: '/tmp/sess-settle-1.jsonl',
        cwd: '/repo',
        ts: 1_000,
      });
      daemon.handleBeacon({
        kind: 'agent_settled',
        agentType: 'claude-code',
        sessionId: 'sess-settle-1',
        sessionPath: '/tmp/sess-settle-1.jsonl',
        cwd: '/repo',
        ts: 2_000,
      });
      // 2) Duplicate agent_settled while already idle should not re-trigger
      daemon.handleBeacon({
        kind: 'agent_settled',
        agentType: 'claude-code',
        sessionId: 'sess-settle-1',
        sessionPath: '/tmp/sess-settle-1.jsonl',
        cwd: '/repo',
        ts: 3_000,
      });

      expect(settledKeys).toEqual(['sess:sess-settle-1:0']);
      expect(logs.some((line) => line.includes('onSessionSettled failed: syncer boom'))).toBe(true);
    } finally {
      await daemon.stop();
    }
  });

  it('defaults compact timeout to 180s and applies failure backoff cooldown to automatic compact only', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-27T05:00:00.000Z'));
      const compactTimeouts: number[] = [];
      let failCompact = true;
      const errors: string[] = [];

      const syncer = new SmartFlowBackgroundSyncer({
        compactIntervalMs: 1_000,
        compactFailureCooldownMs: 60_000,
        startupCompactDelayMs: 100,
        onError: (detail) => errors.push(detail),
        runner: async (args, timeoutMs) => {
          if (args[0] === 'compact') {
            compactTimeouts.push(timeoutMs);
            if (failCompact) {
              throw new Error('simulated compact timeout');
            }
            return JSON.stringify({ vacuumed: true });
          }
          return JSON.stringify({
            totals: { syncedFiles: 0, newTurns: 0, newInvocations: 0 },
            byAgent: [],
          });
        },
      });

      // 1) Manual runCompactNow uses 180_000ms default timeout and records failure timestamp
      expect(await syncer.runCompactNow()).toBe(false);
      expect(compactTimeouts).toEqual([180_000]);
      expect(errors).toEqual(['smartflow compact error: simulated compact timeout']);

      // 2) Advance past compactIntervalMs (still inside 60s failure cooldown):
      //    post-sync automatic compact AND startup compact check MUST skip
      await vi.advanceTimersByTimeAsync(5_000);
      await syncer.runOnce();
      syncer.scheduleStartupCompactCheck();
      await vi.advanceTimersByTimeAsync(200);
      expect(compactTimeouts).toHaveLength(1);

      // 3) Explicit manual runCompactNow STILL runs immediately even during cooldown
      expect(await syncer.runCompactNow()).toBe(false);
      expect(compactTimeouts).toHaveLength(2);

      // 4) After failure cooldown elapses, automatic compact runs again and clears cooldown on success
      failCompact = false;
      await vi.advanceTimersByTimeAsync(60_000);
      await syncer.runOnce();
      expect(compactTimeouts).toHaveLength(3);
      expect(compactTimeouts[2]).toBe(180_000);
    } finally {
      vi.useRealTimers();
    }
  });
});
