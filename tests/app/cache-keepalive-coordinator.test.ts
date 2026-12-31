import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  defaultAgyKeepaliveTargetDir,
  readKeepalivePolicySync,
} from '../../src/adapters/keepalive/index.js';
import {
  CacheKeepaliveCoordinator,
  DEFAULT_KEEPALIVE_PROBE_WINDOW_MS,
  type KeepaliveSessionRecordView,
} from '../../src/app/daemon/cache-keepalive-coordinator.js';
import { LiveDaemon } from '../../src/app/live-daemon.js';
import { SessionEngine } from '../../src/domain/session-engine.js';
import type { AssistantNoteFact, FactEvent, LifecycleFact, UserPromptFact } from '../../src/domain/types.js';
import type { CacheKeepaliveChannel, KeepaliveDispatchTarget } from '../../src/ports/cache-keepalive.js';
import type { BeaconEvent, IpcServerHandlers, IpcServerPort, IngestionPort } from '../../src/ports/live.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeWarmNote(id: string, ts: number, model = 'gemini-3-pro'): AssistantNoteFact {
  return {
    kind: 'assistant_note',
    id,
    parentId: null,
    ts,
    text: 'done',
    hasThinking: false,
    stopReason: 'stop',
    model,
    uncachedInputTokens: 1_000,
    cacheReadTokens: 149_000,
    outputTokens: 100,
    totalTokens: 150_100,
  };
}

function makeRecord(overrides: Partial<KeepaliveSessionRecordView> & { sessionId: string; lastActivityAt: number }): KeepaliveSessionRecordView {
  const facts: readonly FactEvent[] = overrides.facts ?? [
    makeWarmNote(`${overrides.sessionId}-n1`, overrides.lastActivityAt - 60_000),
    makeWarmNote(`${overrides.sessionId}-n2`, overrides.lastActivityAt),
  ];
  return {
    agentType: 'antigravity',
    cwd: '/Users/dev/app',
    isActive: true,
    isRunning: false,
    facts,
    ...overrides,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('CacheKeepaliveCoordinator', () => {
  it('syncs policy snapshot on init and mutations, and marks top-2 idle root sessions withinConcurrencyCap', () => {
    const homeDir = makeTempDir('vigil-ka-coord-');
    const now = 10_000_000;
    const records: KeepaliveSessionRecordView[] = [
      makeRecord({ sessionId: 's-top1', lastActivityAt: now - 10_000 }),
      makeRecord({ sessionId: 's-top2', lastActivityAt: now - 20_000 }),
      makeRecord({ sessionId: 's-third', lastActivityAt: now - 30_000 }),
      makeRecord({ sessionId: 's-sub', lastActivityAt: now - 5_000, parentSessionId: 's-top1' }),
      makeRecord({ sessionId: 's-busy', lastActivityAt: now - 1_000, isRunning: true }),
    ];
    let stateChanges = 0;

    const coordinator = new CacheKeepaliveCoordinator({
      homeDir,
      getRecords: () => records,
      hasPendingInteraction: () => false,
      isSidecarHealthy: () => true,
      onStateChanged: () => {
        stateChanges += 1;
      },
      now: () => now,
    });

    try {
      expect(readKeepalivePolicySync({ homeDir }).config.enabled).toBe(true);
      expect(readKeepalivePolicySync({ homeDir }).hostPresence).toEqual({
        isSleeping: false,
        isScreenLocked: false,
        isLowPowerMode: false,
        isOnBattery: false,
      });

      coordinator.updateConfig({ enabled: true, maxPingsPerIdleWindow: 4 });
      coordinator.updateHostPresence({
        isSleeping: false,
        isScreenLocked: false,
        isLowPowerMode: false,
        isOnBattery: true,
      });
      coordinator.toggleSessionPaused('s-top2', true);

      const policy = readKeepalivePolicySync({ homeDir });
      expect(policy.config.enabled).toBe(true);
      expect(policy.config.maxPingsPerIdleWindow).toBe(4);
      expect(policy.hostPresence.isOnBattery).toBe(true);
      expect(policy.pausedSessionIds).toEqual(['s-top2']);
      expect(stateChanges).toBeGreaterThanOrEqual(3);

      const ctxMap = coordinator.buildKeepaliveContextMap(now);
      expect(ctxMap.get('s-top1')?.withinConcurrencyCap).toBe(true);
      expect(ctxMap.get('s-top2')?.withinConcurrencyCap).toBe(true);
      expect(ctxMap.get('s-top2')?.isSessionPaused).toBe(true);
      expect(ctxMap.get('s-third')?.withinConcurrencyCap).toBe(false);
      expect(ctxMap.get('s-sub')?.isSubagent).toBe(true);
      expect(ctxMap.get('s-sub')?.withinConcurrencyCap).toBe(false);
      expect(ctxMap.get('s-busy')?.withinConcurrencyCap).toBe(false);
    } finally {
      coordinator.stop();
    }
  });

  it('dispatches at most one Antigravity probe only inside the pre-expiry window and respects guards', async () => {
    const homeDir = makeTempDir('vigil-ka-tick-');
    // gemini-3-pro default TTL is 300_000ms (5m); preExpiryLeadSec default is 30s -> fire in (10s, 30s] remaining.
    const now = 20_000_000;
    const dispatched: KeepaliveDispatchTarget[] = [];
    const fakeChannel: CacheKeepaliveChannel & { isSidecarHealthy: () => boolean } = {
      id: 'antigravity-sidecar',
      capability: 'native_turn',
      isSidecarHealthy: () => true,
      canHandle: (target) => target.agentType === 'antigravity',
      sendKeepalive: async (target) => {
        dispatched.push(target);
        return {
          ok: true,
          outcome: 'hit',
          sessionId: target.sessionId,
          channel: 'antigravity-sidecar',
          dispatchedAt: now,
          completedAt: now + 50,
        };
      },
    };

    const records: KeepaliveSessionRecordView[] = [
      // Eligible: 20s remaining before 5m expiry.
      makeRecord({ sessionId: 'agy-due', agentType: 'antigravity', lastActivityAt: now - 280_000 }),
      // Also due, but second most recent -> blocked by maxConcurrentPings=1 per tick? Actually sequential in same tick,
      // wait: it finishes first then second runs unless remaining cap prevents it. Let's mark second as paused to verify guard!
      makeRecord({ sessionId: 'agy-paused', agentType: 'antigravity', lastActivityAt: now - 282_000 }),
      // Pi session: native_silent, daemon MUST NOT dispatch via AGY sidecar.
      makeRecord({ sessionId: 'pi-due', agentType: 'pi', lastActivityAt: now - 280_000 }),
      // Not due yet: 120s remaining.
      makeRecord({ sessionId: 'agy-fresh', agentType: 'antigravity', lastActivityAt: now - 180_000 }),
    ];

    const coordinator = new CacheKeepaliveCoordinator({
      homeDir,
      initialConfig: { enabled: true, pauseOnBattery: true },
      sidecarChannel: fakeChannel,
      getRecords: () => records,
      hasPendingInteraction: () => false,
      now: () => now,
      maxConcurrentPings: 1,
    });

    try {
      coordinator.toggleSessionPaused('agy-paused', true);
      await coordinator.runTick(now);
      expect(dispatched.map((d) => d.sessionId)).toEqual(['agy-due']);

      // On battery with pauseOnBattery=true -> zero dispatches.
      dispatched.length = 0;
      coordinator.updateHostPresence({
        isSleeping: false,
        isScreenLocked: false,
        isLowPowerMode: false,
        isOnBattery: true,
      });
      await coordinator.runTick(now);
      expect(dispatched).toHaveLength(0);
    } finally {
      coordinator.stop();
    }
  });

  it('tracks isKeepaliveProbeWindowActive while in-flight and within 25s of dispatch', async () => {
    const homeDir = makeTempDir('vigil-ka-window-');
    let now = 30_000_000;
    let resolveDispatch!: () => void;
    const dispatchGate = new Promise<void>((resolve) => {
      resolveDispatch = resolve;
    });
    const fakeChannel: CacheKeepaliveChannel & { isSidecarHealthy: () => boolean } = {
      id: 'antigravity-sidecar',
      capability: 'native_turn',
      isSidecarHealthy: () => true,
      canHandle: (target) => target.agentType === 'antigravity',
      sendKeepalive: async (target) => {
        await dispatchGate;
        return {
          ok: true,
          outcome: 'hit',
          sessionId: target.sessionId,
          channel: 'antigravity-sidecar',
          dispatchedAt: now,
          completedAt: now + 100,
        };
      },
    };
    const records: KeepaliveSessionRecordView[] = [
      makeRecord({ sessionId: 'agy-win', agentType: 'antigravity', lastActivityAt: now - 280_000 }),
    ];
    const coordinator = new CacheKeepaliveCoordinator({
      homeDir,
      initialConfig: { enabled: true },
      sidecarChannel: fakeChannel,
      getRecords: () => records,
      hasPendingInteraction: () => false,
      now: () => now,
      maxConcurrentPings: 1,
    });

    try {
      expect(coordinator.isKeepaliveProbeWindowActive('agy-win', now)).toBe(false);
      const tickPromise = coordinator.runTick(now);
      expect(coordinator.isKeepaliveProbeWindowActive('agy-win', now)).toBe(true);
      expect(coordinator.isKeepaliveProbeWindowActive('other', now)).toBe(false);

      resolveDispatch();
      await tickPromise;

      expect(
        coordinator.isKeepaliveProbeWindowActive('agy-win', now + DEFAULT_KEEPALIVE_PROBE_WINDOW_MS - 1),
      ).toBe(true);
      expect(
        coordinator.isKeepaliveProbeWindowActive('agy-win', now + DEFAULT_KEEPALIVE_PROBE_WINDOW_MS),
      ).toBe(false);
      expect(coordinator.isKeepaliveProbeWindowActive('agy-win', now - 1)).toBe(false);
    } finally {
      coordinator.stop();
    }
  });
});

describe('LiveDaemon silent keepalive beacon suppression', () => {
  it('ignores synthetic cache_keepalive beacons without waking session or triggering settle notifications', async () => {
    const homeDir = makeTempDir('vigil-ka-daemon-');
    let ipcHandlers: IpcServerHandlers | undefined;
    const ipc: IpcServerPort = {
      start: async (handlers) => {
        ipcHandlers = handlers;
      },
      stop: async () => {},
      broadcast: () => {},
    };
    const ingestion: IngestionPort = {
      start: async () => {},
      stop: async () => {},
    };
    const onSessionSettled = vi.fn();

    const daemon = new LiveDaemon({
      homeDir,
      ipc,
      ingestion,
      diagnoser: {
        diagnose: async () => [],
        getUsageSummary: () => undefined,
      } as never,
      createEngine: () => new SessionEngine(),
      onSessionSettled,
      enableCodexAppServer: false,
      runtimeStateStore: null,
      hygieneSnoozeStore: null,
      commandSloOverridesStore: null,
    });

    await daemon.start();
    try {
      const baseTs = Date.now() - 60_000;
      const realStart: BeaconEvent = {
        kind: 'agent_settled',
        agentType: 'pi',
        sessionId: 'pi-live-1',
        cwd: '/Users/dev/project',
        sessionPath: join(homeDir, 'pi-live-1.jsonl'),
        ts: baseTs,
      };
      daemon.handleBeacon(realStart);
      const before = daemon.getSnapshots().find((s) => s.sessionId === 'pi-live-1');
      expect(before?.liveState).toBe('idle');
      expect(before?.lastActivityAt).toBe(baseTs);
      onSessionSettled.mockClear();

      const syntheticBeacon: BeaconEvent = {
        kind: 'agent_settled',
        agentType: 'pi',
        sessionId: 'pi-live-1',
        cwd: '/Users/dev/project',
        ts: baseTs + 30_000,
        synthetic: 'cache_keepalive',
        stopReason: 'cache_keepalive',
      };
      expect(ipcHandlers?.onBeacon(syntheticBeacon)).toBeUndefined();

      const after = daemon.getSnapshots().find((s) => s.sessionId === 'pi-live-1');
      expect(after?.liveState).toBe('idle');
      expect(after?.lastActivityAt).toBe(baseTs);
      expect(onSessionSettled).not.toHaveBeenCalled();

      // Synthetic beacon for an unknown session must NOT create a ghost session record.
      expect(
        daemon.handleBeacon({
          kind: 'user_prompt_submit',
          agentType: 'pi',
          sessionId: 'pi-ghost',
          cwd: '/Users/dev/project',
          ts: baseTs + 40_000,
          synthetic: 'cache_keepalive',
        }),
      ).toBeUndefined();
      expect(daemon.getSnapshots().find((s) => s.sessionId === 'pi-ghost')).toBeUndefined();
    } finally {
      await daemon.stop();
    }
  });

  it('does not bump activity, wake dismissed workspaces, or run observers for synthetic keepalive batches', async () => {
    const homeDir = makeTempDir('vigil-ka-batch-');
    const broadcasts: Array<{ type: string }> = [];
    const ipc: IpcServerPort = {
      start: async () => {},
      stop: async () => {},
      broadcast: (msg) => {
        broadcasts.push({ type: (msg as { type: string }).type });
      },
    };
    const ingestion: IngestionPort = {
      start: async () => {},
      stop: async () => {},
    };
    const onSessionSettled = vi.fn();
    const diagnose = vi.fn(async () => []);
    let now = 1_700_000_600_000;

    const daemon = new LiveDaemon({
      homeDir,
      ipc,
      ingestion,
      diagnoser: {
        diagnose,
        getUsageSummary: () => undefined,
      } as never,
      createEngine: () => new SessionEngine(),
      onSessionSettled,
      enableCodexAppServer: false,
      runtimeStateStore: null,
      hygieneSnoozeStore: null,
      commandSloOverridesStore: null,
      now: () => now,
    });

    await daemon.start();
    try {
      const settledTs = now - 40 * 60_000;
      const realPrompt: UserPromptFact = {
        kind: 'user_prompt',
        id: 'p-1',
        parentId: null,
        ts: settledTs - 1_000,
        text: 'Summarize repo',
      };
      const realNote: AssistantNoteFact = {
        ...makeWarmNote('n-1', settledTs),
      };
      daemon.handleBatch({
        agentType: 'antigravity',
        sessionId: 'agy-settled-1',
        cwd: '/Users/dev/project',
        sourcePath: join(homeDir, 'agy-settled-1.jsonl'),
        reset: true,
        events: [realPrompt, realNote],
      });

      const before = daemon.getSnapshots().find((s) => s.sessionId === 'agy-settled-1');
      expect(before?.lastActivityAt).toBe(settledTs);
      expect(before?.isActive).toBe(false);
      expect(daemon.clearCompletedWorkspaces()).toBe(1);
      expect(daemon.getWorkspaces()).toHaveLength(0);

      broadcasts.length = 0;
      onSessionSettled.mockClear();
      diagnose.mockClear();

      const syntheticPrompt: UserPromptFact = {
        kind: 'user_prompt',
        id: 'ka-p-1',
        parentId: 'n-1',
        ts: now,
        text: '[vigil-keepalive:deadbeef] Reply OK only.',
        synthetic: 'cache_keepalive',
      };
      const syntheticNote: AssistantNoteFact = {
        ...makeWarmNote('ka-n-1', now + 500),
        parentId: 'ka-p-1',
        text: 'OK',
        synthetic: 'cache_keepalive',
      };
      daemon.handleBatch({
        agentType: 'antigravity',
        sessionId: 'agy-settled-1',
        cwd: '/Users/dev/project',
        sourcePath: join(homeDir, 'agy-settled-1.jsonl'),
        events: [syntheticPrompt, syntheticNote],
      });

      const after = daemon.getSnapshots().find((s) => s.sessionId === 'agy-settled-1');
      expect(after?.lastActivityAt).toBe(settledTs);
      expect(after?.isActive).toBe(false);
      expect(after?.liveState).toBe('idle');
      // Dismissed completed workspace stays hidden.
      expect(daemon.getWorkspaces()).toHaveLength(0);
      // Snapshot refreshed and audit ledger updated without triggering incremental session_update / L2 / settle hooks.
      expect(broadcasts).toEqual([
        { type: 'cache_keepalive_audit_snapshot' },
        { type: 'snapshot' },
      ]);
      expect(onSessionSettled).not.toHaveBeenCalled();
      expect(diagnose).not.toHaveBeenCalled();

      // Synthetic facts were still fed into record.facts so keepalive accounting updates.
      const internalRecord = (
        daemon as unknown as {
          records: Map<string, { facts: readonly FactEvent[]; hasSeenRealActivity: boolean }>;
        }
      ).records.values();
      const matching = [...internalRecord].find((r) =>
        r.facts.some((f) => f.id === 'ka-n-1'),
      );
      expect(matching).toBeDefined();
    } finally {
      await daemon.stop();
    }
  });

  it('suppresses transient thinking/idle lifecycle-only batches during an active keepalive probe window', async () => {
    const homeDir = makeTempDir('vigil-ka-race-');
    const ipc: IpcServerPort = {
      start: async () => {},
      stop: async () => {},
      broadcast: () => {},
    };
    const ingestion: IngestionPort = {
      start: async () => {},
      stop: async () => {},
    };
    const onSessionSettled = vi.fn();
    let now = 1_700_000_900_000;

    const daemon = new LiveDaemon({
      homeDir,
      ipc,
      ingestion,
      diagnoser: {
        diagnose: async () => [],
        getUsageSummary: () => undefined,
      } as never,
      createEngine: () => new SessionEngine(),
      onSessionSettled,
      enableCodexAppServer: false,
      runtimeStateStore: null,
      hygieneSnoozeStore: null,
      commandSloOverridesStore: null,
      now: () => now,
    });

    await daemon.start();
    try {
      const settledTs = now - 40 * 60_000;
      daemon.handleBatch({
        agentType: 'antigravity',
        sessionId: 'agy-race-1',
        cwd: '/Users/dev/project',
        sourcePath: join(homeDir, 'agy-race-1.jsonl'),
        reset: true,
        events: [
          {
            kind: 'user_prompt',
            id: 'rp-1',
            parentId: null,
            ts: settledTs - 1_000,
            text: 'Run check',
          },
          makeWarmNote('rn-1', settledTs),
        ],
      });

      const coordinator = (
        daemon as unknown as {
          cacheKeepaliveCoordinator: {
            isKeepaliveProbeWindowActive: (sessionId: string, nowMs?: number) => boolean;
          };
        }
      ).cacheKeepaliveCoordinator;
      const probeSpy = vi
        .spyOn(coordinator, 'isKeepaliveProbeWindowActive')
        .mockReturnValue(true);

      onSessionSettled.mockClear();
      const thinkingFact: LifecycleFact = {
        kind: 'lifecycle',
        id: 'lc-think',
        parentId: null,
        ts: now,
        state: 'thinking',
      };
      const idleFact: LifecycleFact = {
        kind: 'lifecycle',
        id: 'lc-idle',
        parentId: null,
        ts: now + 100,
        state: 'idle',
      };

      daemon.handleBatch({
        agentType: 'antigravity',
        sessionId: 'agy-race-1',
        cwd: '/Users/dev/project',
        sourcePath: join(homeDir, 'agy-race-1.jsonl'),
        events: [thinkingFact],
      });
      const mid = daemon.getSnapshots().find((s) => s.sessionId === 'agy-race-1');
      expect(mid?.liveState).toBe('idle');
      expect(mid?.isActive).toBe(false);
      expect(mid?.lastActivityAt).toBe(settledTs);

      // Even if a transient busy state already existed, idle inside probe window settles cleanly without notifySessionSettled.
      const internalRecords = (
        daemon as unknown as {
          records: Map<string, { sessionId: string; liveState: string }>;
        }
      ).records;
      const rec = [...internalRecords.values()].find((r) => r.sessionId === 'agy-race-1');
      expect(rec).toBeDefined();
      rec!.liveState = 'thinking';

      daemon.handleBatch({
        agentType: 'antigravity',
        sessionId: 'agy-race-1',
        cwd: '/Users/dev/project',
        sourcePath: join(homeDir, 'agy-race-1.jsonl'),
        events: [idleFact],
      });
      const after = daemon.getSnapshots().find((s) => s.sessionId === 'agy-race-1');
      expect(after?.liveState).toBe('idle');
      expect(after?.isActive).toBe(false);
      expect(after?.lastActivityAt).toBe(settledTs);
      expect(onSessionSettled).not.toHaveBeenCalled();

      // A real user_prompt inside the probe window still proceeds normally.
      daemon.handleBatch({
        agentType: 'antigravity',
        sessionId: 'agy-race-1',
        cwd: '/Users/dev/project',
        sourcePath: join(homeDir, 'agy-race-1.jsonl'),
        events: [
          {
            kind: 'user_prompt',
            id: 'rp-2',
            parentId: 'rn-1',
            ts: now + 200,
            text: 'Real follow-up',
          },
        ],
      });
      const afterReal = daemon.getSnapshots().find((s) => s.sessionId === 'agy-race-1');
      expect(afterReal?.isActive).toBe(true);
      expect(afterReal?.lastActivityAt).toBe(now);

      probeSpy.mockRestore();
    } finally {
      await daemon.stop();
    }
  });

  it('records persistent keepalive audit entries across dispatch, skip throttling, Pi beacon, and synthetic facts', async () => {
    const homeDir = makeTempDir('vigil-ka-audit-coord-');
    const now = 40_000_000;
    const broadcasts: Array<{ type: string; snapshot?: unknown }> = [];
    const fakeChannel: CacheKeepaliveChannel & { isSidecarHealthy: () => boolean } = {
      id: 'antigravity-sidecar',
      capability: 'native_turn',
      isSidecarHealthy: () => true,
      canHandle: (target) => target.agentType === 'antigravity',
      sendKeepalive: async (target) => ({
        ok: target.sessionId !== 'agy-fail',
        outcome: target.sessionId === 'agy-fail' ? 'error' : 'hit',
        sessionId: target.sessionId,
        channel: 'antigravity-sidecar',
        dispatchedAt: now,
        ...(target.sessionId === 'agy-fail' ? { errorMessage: 'sidecar_timeout' } : {}),
      }),
    };

    const records: KeepaliveSessionRecordView[] = [
      makeRecord({ sessionId: 'agy-ok', agentType: 'antigravity', lastActivityAt: now - 280_000 }),
      makeRecord({ sessionId: 'agy-paused', agentType: 'antigravity', lastActivityAt: now - 250_000 }),
    ];

    const coordinator = new CacheKeepaliveCoordinator({
      homeDir,
      initialConfig: { enabled: true },
      sidecarChannel: fakeChannel,
      getRecords: () => records,
      hasPendingInteraction: () => false,
      onAuditChanged: (snapshot) => {
        broadcasts.push({ type: 'cache_keepalive_audit_snapshot', snapshot });
      },
      now: () => now,
      maxConcurrentPings: 1,
    });

    try {
      coordinator.toggleSessionPaused('agy-paused', true);
      await coordinator.runTick(now);
      // Second tick at +10s must throttle the same (agy-paused, session_paused) skip
      await coordinator.runTick(now + 10_000);

      // Pi synthetic beacon
      coordinator.notifySyntheticBeacon({
        kind: 'agent_settled',
        agentType: 'pi',
        sessionId: 'pi-warm-1',
        cwd: '/Users/dev/pi-app',
        ts: now + 20_000,
        synthetic: 'cache_keepalive',
        stopReason: 'cache_keepalive',
      });

      // Verified synthetic AssistantNoteFact (hit + miss_cold)
      coordinator.recordSyntheticFactAudit(
        {
          sessionId: 'pi-warm-1',
          agentType: 'pi',
          cwd: '/Users/dev/pi-app',
        },
        [
          {
            kind: 'assistant_note',
            id: 'syn-hit-1',
            parentId: null,
            ts: now + 25_000,
            text: 'OK',
            hasThinking: false,
            stopReason: 'stop',
            model: 'claude-sonnet-4-6',
            cacheReadTokens: 100_000,
            uncachedInputTokens: 500,
            outputTokens: 10,
            totalTokens: 100_510,
            synthetic: 'cache_keepalive',
          },
          {
            kind: 'assistant_note',
            id: 'syn-miss-1',
            parentId: null,
            ts: now + 30_000,
            text: 'OK',
            hasThinking: false,
            stopReason: 'stop',
            model: 'claude-sonnet-4-6',
            cacheReadTokens: 0,
            uncachedInputTokens: 100_500,
            outputTokens: 10,
            totalTokens: 100_510,
            synthetic: 'cache_keepalive',
          },
        ],
      );

      const snap = coordinator.getAuditSnapshot({ nowMs: now + 35_000 });
      expect(snap.summary.warmedCount).toBe(3); // 1 agy dispatched + 1 pi beacon + 1 hit
      expect(snap.summary.verifiedHitCount).toBe(1);
      expect(snap.summary.missColdCount).toBe(1);
      expect(snap.summary.skippedCount).toBe(1);
      expect(snap.summary.skipReasonCounts).toEqual({ session_paused: 1 });
      expect(snap.summary.totalCacheReadTokens).toBe(100_000);
      expect(snap.summary.estimatedSavedTokens).toBe(90_000);
      expect(broadcasts.length).toBeGreaterThanOrEqual(5);

      const cleared = coordinator.clearAudit();
      expect(cleared.summary.totalRecords).toBe(0);
    } finally {
      coordinator.stop();
    }
  });

  it('enriches audit snapshot with agySidecarStatus and installs/uninstalls sidecar via installAgySidecar', async () => {
    const homeDir = makeTempDir('vigil-ka-sidecar-coord-');
    const now = 50_000_000;
    const broadcasts: Array<{ agySidecarStatus?: string }> = [];

    const coordinator = new CacheKeepaliveCoordinator({
      homeDir,
      getRecords: () => [],
      hasPendingInteraction: () => false,
      isSidecarHealthy: () => false,
      onAuditChanged: (snapshot) => {
        broadcasts.push({ agySidecarStatus: snapshot.agySidecarStatus });
      },
      now: () => now,
    });

    try {
      const initial = coordinator.getAuditSnapshot({ nowMs: now });
      expect(initial.agySidecarStatus).toBe('not_applicable');
      expect(initial.agySidecarTargetDir).toBe(defaultAgyKeepaliveTargetDir(homeDir));

      mkdirSync(join(homeDir, '.gemini', 'config'), { recursive: true });
      expect(coordinator.getAuditSnapshot({ nowMs: now }).agySidecarStatus).toBe('not_installed');

      const installRes = await coordinator.installAgySidecar({
        nodeExecutable: '/opt/homebrew/bin/node',
      });
      expect(installRes.ok).toBe(true);
      expect(installRes.snapshot.agySidecarStatus).toBe('installed_inactive');
      expect(broadcasts.at(-1)?.agySidecarStatus).toBe('installed_inactive');

      mkdirSync(join(homeDir, '.agentpulse'), { recursive: true });
      writeFileSync(
        join(homeDir, '.agentpulse', 'keepalive-sidecar-heartbeat.json'),
        JSON.stringify({ agentapiAvailable: true, hasLsAddress: true, updatedAt: now - 2_000 }),
        'utf8',
      );
      expect(coordinator.getAuditSnapshot({ nowMs: now }).agySidecarStatus).toBe('running');

      const uninstallRes = await coordinator.installAgySidecar({ uninstall: true });
      expect(uninstallRes.ok).toBe(true);
      expect(uninstallRes.snapshot.agySidecarStatus).toBe('not_installed');
      expect(broadcasts.at(-1)?.agySidecarStatus).toBe('not_installed');
    } finally {
      coordinator.stop();
    }
  });
});
