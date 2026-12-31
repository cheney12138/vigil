import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { UnixSocketClient } from '../../src/adapters/ipc/unix-socket-client.js';
import { UnixSocketServer } from '../../src/adapters/ipc/unix-socket-server.js';
import { LiveDaemon } from '../../src/app/live-daemon.js';
import { SessionEngine } from '../../src/domain/index.js';
import type {
  AgentSourceStatus,
  BeaconEvent,
  HarnessWorkshopSnapshot,
  IpcServerMessage,
  L2DiagnosisRequest,
  LiveFactsBatch,
  LiveIngestionPort,
  SemanticAnnotation,
  SemanticDiagnoserPort,
} from '../../src/ports/index.js';

const tempDirs: string[] = [];
const cleanupFns: Array<() => Promise<void> | void> = [];

async function makeTempDir(prefix = 'vigil-ipc-throttle-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor<T>(
  probe: () => T | undefined | null | false,
  label: string,
  timeoutMs = 5000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const val = probe();
    if (val) return val;
    if (Date.now() > deadline) {
      throw new Error(`timeout waiting for ${label} (${timeoutMs}ms)`);
    }
    await delay(15);
  }
}

class NoopIngestion implements LiveIngestionPort {
  async start(onBatch: (batch: LiveFactsBatch) => void): Promise<void> {
    void onBatch;
  }
  async stop(): Promise<void> {}
}

class NoopDiagnoser implements SemanticDiagnoserPort {
  readonly name = 'noop';
  async diagnose(request: L2DiagnosisRequest): Promise<SemanticAnnotation> {
    return {
      id: `ann:${request.episodeId}`,
      targetEpisodeId: request.episodeId,
      verdict: 'uncertain',
      confidence: 'low',
      headline: '',
      reasoning: '',
      model: 'noop',
      promptVersion: 'test',
      createdAt: 0,
    };
  }
}

afterEach(async () => {
  vi.useRealTimers();
  while (cleanupFns.length > 0) {
    const fn = cleanupFns.pop()!;
    await fn();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe('IPC snapshot throttle & cold payload hygiene', () => {
  it('omits unchanged cold payloads on repeat broadcastSnapshot while sending full snapshot to new subscribers', async () => {
    const dir = await makeTempDir();
    const socketPath = path.join(dir, 'vigil.sock');
    const ipc = new UnixSocketServer({ socketPath });

    let agentSources: readonly AgentSourceStatus[] = [
      {
        id: 'antigravity',
        displayName: 'Antigravity',
        detected: true,
        installed: true,
        monitoringEnabled: true,
        hookInstalled: true,
        hookOutdated: false,
        configPath: '/tmp/ag.json',
      } as unknown as AgentSourceStatus,
    ];
    let harnessWorkshop: HarnessWorkshopSnapshot = {
      generatedAt: 1000,
      windowDays: 7,
      summary: { totalSessions: 1, totalToolCalls: 2, totalErrors: 0 },
    } as unknown as HarnessWorkshopSnapshot;

    const daemon = new LiveDaemon({
      ipc,
      ingestion: new NoopIngestion(),
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      getAgentSources: () => agentSources,
      getHarnessWorkshop: () => harnessWorkshop,
      homeDir: dir,
      vigilRoot: path.join(dir, '.vigil'),
      runtimeStateStore: null,
      codexAppServerBridge: null,
    });
    await daemon.start();
    cleanupFns.push(() => daemon.stop());

    const client1Msgs: IpcServerMessage[] = [];
    const client1 = new UnixSocketClient({ socketPath, reconnect: false });
    client1.onMessage((m) => client1Msgs.push(m));
    await client1.connect();
    cleanupFns.push(() => client1.close());

    await waitFor(
      () => client1Msgs.find((m) => m.type === 'snapshot'),
      'client1 initial snapshot',
    );

    const internal = daemon as unknown as { broadcastSnapshot: () => void };
    const startIdx = client1Msgs.length;
    internal.broadcastSnapshot();
    internal.broadcastSnapshot();

    await waitFor(
      () => client1Msgs.slice(startIdx).filter((m) => m.type === 'snapshot').length >= 2,
      'two broadcast snapshots',
    );
    const snaps = client1Msgs
      .slice(startIdx)
      .filter((m): m is Extract<IpcServerMessage, { type: 'snapshot' }> => m.type === 'snapshot');

    expect(snaps[0]?.agentSources).toBeDefined();
    expect(snaps[0]?.harnessWorkshop).toBeDefined();
    expect(snaps[0]?.approvalAudit).toBeDefined();
    expect(snaps[0]?.autoCompactAudit).toBeDefined();
    expect(snaps[0]?.commandSloConfig).toBeDefined();

    expect(snaps[1]?.agentSources).toBeUndefined();
    expect(snaps[1]?.harnessWorkshop).toBeUndefined();
    expect(snaps[1]?.approvalAudit).toBeUndefined();
    expect(snaps[1]?.autoCompactAudit).toBeUndefined();
    expect(snaps[1]?.commandSloConfig).toBeUndefined();

    // Changing only one cold field re-emits just that field.
    agentSources = [
      {
        ...agentSources[0]!,
        monitoringEnabled: false,
      } as unknown as AgentSourceStatus,
    ];
    const changeStart = client1Msgs.length;
    internal.broadcastSnapshot();
    await waitFor(
      () => client1Msgs.slice(changeStart).find((m) => m.type === 'snapshot'),
      'changed cold field snapshot',
    );
    const changedSnap = client1Msgs
      .slice(changeStart)
      .find((m): m is Extract<IpcServerMessage, { type: 'snapshot' }> => m.type === 'snapshot')!;
    expect(changedSnap.agentSources).toHaveLength(1);
    expect(changedSnap.harnessWorkshop).toBeUndefined();
    expect(changedSnap.approvalAudit).toBeUndefined();

    // New subscriber MUST always receive the full snapshot via replySnapshot.
    const client2Msgs: IpcServerMessage[] = [];
    const client2 = new UnixSocketClient({ socketPath, reconnect: false });
    client2.onMessage((m) => client2Msgs.push(m));
    await client2.connect();
    cleanupFns.push(() => client2.close());

    const c2Snap = await waitFor(
      () =>
        client2Msgs.find(
          (m): m is Extract<IpcServerMessage, { type: 'snapshot' }> => m.type === 'snapshot',
        ),
      'client2 initial full snapshot',
    );
    expect(c2Snap.agentSources).toHaveLength(1);
    expect(c2Snap.harnessWorkshop).toBeDefined();
    expect(c2Snap.approvalAudit).toBeDefined();
    expect(c2Snap.autoCompactAudit).toBeDefined();
    expect(c2Snap.commandSloConfig).toBeDefined();
  });

  it('UnixSocketServer.broadcast skips JSON.stringify when zero clients are subscribed', async () => {
    const dir = await makeTempDir();
    const socketPath = path.join(dir, 'zero-sub.sock');
    const ipc = new UnixSocketServer({ socketPath });
    await ipc.start({
      getSnapshot: () => [],
      onBeacon: () => {},
    });
    cleanupFns.push(() => ipc.stop());

    let getterCalled = 0;
    const msg = {
      type: 'pong',
      get ts() {
        getterCalled += 1;
        return Date.now();
      },
    } as IpcServerMessage;

    ipc.broadcast(msg);
    expect(getterCalled).toBe(0);
  });

  it('coalesces busy thinking<->executing_tool flips, skips identical broadcastSnapshot, and throttles workspaces while flushing waiting_user immediately', async () => {
    vi.useFakeTimers();
    const dir = await makeTempDir();
    let nowMs = 1_700_000_000_000;
    const broadcasted: IpcServerMessage[] = [];
    const fakeIpc = {
      start: async () => {},
      stop: async () => {},
      broadcast: (msg: IpcServerMessage) => {
        broadcasted.push(msg);
      },
      broadcastLlmUsageAudit: () => {},
      broadcastAutoCompactAudit: () => {},
      broadcastCacheKeepaliveAudit: () => {},
      getSubscriberCount: () => 1,
    };

    const daemon = new LiveDaemon({
      ipc: fakeIpc,
      ingestion: new NoopIngestion(),
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      broadcastDebounceMs: 150,
      now: () => nowMs,
      homeDir: dir,
      vigilRoot: path.join(dir, '.vigil'),
      runtimeStateStore: null,
      codexAppServerBridge: null,
    });
    await daemon.start();
    cleanupFns.push(() => daemon.stop());

    const makeBeacon = (
      kind: BeaconEvent['kind'],
      extra: Partial<BeaconEvent> = {},
    ): BeaconEvent => ({
      kind,
      sessionId: 'burst-1',
      agentType: 'antigravity',
      cwd: path.join(dir, 'repo'),
      ts: nowMs,
      ...extra,
    });

    // Initial prompt transitions undefined -> thinking (urgent entry into busy state, flushes immediately).
    daemon.handleBeacon(makeBeacon('user_prompt_submit', { detail: 'run burst' }));
    expect(
      broadcasted.filter((m) => m.type === 'session_update').length,
    ).toBe(1);
    const firstUpdate = broadcasted.find(
      (m): m is Extract<IpcServerMessage, { type: 'session_update' }> => m.type === 'session_update',
    )!;
    expect(firstUpdate.workspaces).toBeDefined();

    // Rapid busy flips (thinking <-> executing_tool) within debounce window must coalesce!
    broadcasted.length = 0;
    nowMs += 20;
    daemon.handleBeacon(makeBeacon('tool_start', { toolName: 'read_file', toolDetail: 'a.ts' }));
    nowMs += 20;
    daemon.handleBeacon(makeBeacon('tool_end', { toolName: 'read_file' }));
    nowMs += 20;
    daemon.handleBeacon(makeBeacon('tool_start', { toolName: 'edit_file', toolDetail: 'b.ts' }));
    expect(broadcasted.filter((m) => m.type === 'session_update')).toHaveLength(0);

    // Advance past 150ms debounce: emits ONE compact session_update WITHOUT workspaces (within 400ms min interval).
    nowMs += 160;
    vi.advanceTimersByTime(160);
    const coalesced = broadcasted.filter(
      (m): m is Extract<IpcServerMessage, { type: 'session_update' }> => m.type === 'session_update',
    );
    expect(coalesced).toHaveLength(1);
    expect(coalesced[0]!.workspaces).toBeUndefined();

    // Advance past remaining 400ms workspaces coalesce window: trailing workspaces arrives!
    broadcasted.length = 0;
    nowMs += 250;
    vi.advanceTimersByTime(250);
    const trailing = broadcasted.filter(
      (m): m is Extract<IpcServerMessage, { type: 'session_update' }> => m.type === 'session_update',
    );
    expect(trailing).toHaveLength(1);
    expect(trailing[0]!.workspaces).toBeDefined();

    // Urgent transition to waiting_user must flush IMMEDIATELY (0ms).
    broadcasted.length = 0;
    nowMs += 10;
    daemon.handleBeacon(makeBeacon('ui_prompt_start', { detail: 'confirm?' }));
    const urgent = broadcasted.filter(
      (m): m is Extract<IpcServerMessage, { type: 'session_update' }> => m.type === 'session_update',
    );
    expect(urgent).toHaveLength(1);
    expect(urgent[0]!.session.liveState).toBe('waiting_user');

    // Byte-identical repeated broadcastSnapshot() sends ZERO extra frames after cold fields drop.
    broadcasted.length = 0;
    const internal = daemon as unknown as { broadcastSnapshot: () => void };
    internal.broadcastSnapshot(); // #1 full cold fields
    internal.broadcastSnapshot(); // #2 cold fields omitted (different body)
    internal.broadcastSnapshot(); // #3 identical body -> skipped!
    expect(broadcasted.filter((m) => m.type === 'snapshot')).toHaveLength(2);
  });
});
