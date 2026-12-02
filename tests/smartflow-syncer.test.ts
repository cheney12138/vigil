import { describe, expect, it, vi } from 'vitest';

import {
  SmartFlowBackgroundSyncer,
  type SmartFlowSyncSummary,
} from '../src/app/daemon/smartflow-syncer.js';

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
});
