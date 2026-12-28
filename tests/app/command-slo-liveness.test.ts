import { afterEach, describe, expect, it, vi } from 'vitest';

import { CommandSloOverridesStore } from '../../src/adapters/smartflow/command-slo-overrides-store.js';
import { LiveDaemon } from '../../src/app/live-daemon.js';
import { SessionEngine } from '../../src/domain/session-engine.js';
import type {
  FactEvent,
  ProcessProbeResult,
  SemanticAnnotation,
} from '../../src/domain/types.js';
import type {
  IpcServerHandlers,
  IpcServerMessage,
  IpcServerPort,
  LiveFactsBatch,
  LiveIngestionPort,
  SemanticDiagnoserPort,
} from '../../src/ports/index.js';

class NoopIngestion implements LiveIngestionPort {
  async start(_onBatch: (batch: LiveFactsBatch) => void): Promise<void> {}
  async stop(): Promise<void> {}
}

class CapturingIpc implements IpcServerPort {
  readonly socketPath = '/tmp/mock-command-slo-ipc.sock';
  handlers: IpcServerHandlers | undefined;
  readonly broadcasts: IpcServerMessage[] = [];

  async start(handlers: IpcServerHandlers): Promise<void> {
    this.handlers = handlers;
  }
  async stop(): Promise<void> {}
  broadcast(message: IpcServerMessage): void {
    this.broadcasts.push(message);
  }
}

class NoopDiagnoser implements SemanticDiagnoserPort {
  async diagnose(): Promise<SemanticAnnotation | null> {
    return null;
  }
}

const TS = 1_760_000_000_000;
const CWD = '/Users/dev/AlphaApp';
const CLEANUP: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (CLEANUP.length > 0) {
    await CLEANUP.pop()?.();
  }
});

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
}

function commandBatch(sessionId: string, command: string, ts: number, cwd = CWD): LiveFactsBatch {
  const events: FactEvent[] = [
    {
      kind: 'session_meta',
      id: `${sessionId}-m`,
      parentId: null,
      ts,
      sessionId,
      cwd,
      agentType: 'pi',
    },
    {
      kind: 'user_prompt',
      id: `${sessionId}-u`,
      parentId: `${sessionId}-m`,
      ts: ts + 50,
      text: '执行命令',
    },
    {
      kind: 'action_started',
      id: `${sessionId}-a`,
      parentId: `${sessionId}-u`,
      ts: ts + 100,
      callId: `call-${sessionId}`,
      tool: 'bash',
      category: 'verify',
      command,
    },
  ];
  return { sessionId, agentType: 'pi', cwd, events };
}

describe('LiveDaemon 4-state Command SLO liveness, multi-core immunity, and overrides IPC', () => {
  it('never escalates multi_core_active processes to stalled or suspect_amber', async () => {
    let now = TS;
    const ipc = new CapturingIpc();
    const daemon = new LiveDaemon({
      ingestion: new NoopIngestion(),
      ipc,
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      processProbe: {
        async probeCommand(): Promise<ProcessProbeResult> {
          return {
            verdict: 'multi_core_active',
            pid: 9101,
            cpuPercent: 468.2,
            totalSubtreeCpuPercent: 468.2,
            activeWorkersCount: 4,
          };
        },
      },
      now: () => now,
    });
    await daemon.start();
    CLEANUP.push(() => daemon.stop());

    const notifySpy = vi.spyOn(
      daemon as unknown as { notifySessionStalled: (r: unknown, s: string) => void },
      'notifySessionStalled',
    );

    daemon.handleBatch(commandBatch('mc-1', 'python3 scripts/compute.py', TS));
    now = TS + 600_000;
    daemon.checkStalled();
    await flushMicrotasks();

    const snap = daemon.getSnapshots().find((s) => s.sessionId === 'mc-1');
    expect(snap?.liveState).toBe('executing_tool');
    expect(snap?.stalledDiagnosis).toBeUndefined();
    expect(notifySpy).not.toHaveBeenCalled();
  });

  it('keeps single_core_high_cpu silent under strict_deadlock_only, emits suspect_amber (not stalled) under balanced after 4 probes & floor', async () => {
    let now = TS;
    const ipc = new CapturingIpc();
    const store = new CommandSloOverridesStore({ memoryOnly: true, now: () => now });
    const daemon = new LiveDaemon({
      ingestion: new NoopIngestion(),
      ipc,
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      commandSloOverridesStore: store,
      processProbe: {
        async probeCommand(): Promise<ProcessProbeResult> {
          return {
            verdict: 'single_core_high_cpu',
            pid: 9201,
            cpuPercent: 99,
            totalSubtreeCpuPercent: 99,
            activeWorkersCount: 1,
            stdoutBytesDelta: 0,
            pidChurn: false,
          };
        },
      },
      now: () => now,
    });
    await daemon.start();
    CLEANUP.push(() => daemon.stop());

    const notifySpy = vi.spyOn(
      daemon as unknown as { notifySessionStalled: (r: unknown, s: string) => void },
      'notifySessionStalled',
    );

    daemon.handleBatch(commandBatch('sc-1', 'python3 scripts/spin.py', TS));

    // strict_deadlock_only: stays healthy even after 400s
    now = TS + 400_000;
    daemon.checkStalled();
    await flushMicrotasks();
    expect(daemon.getSnapshots().find((s) => s.sessionId === 'sc-1')?.liveState).toBe('executing_tool');
    expect(daemon.getSnapshots().find((s) => s.sessionId === 'sc-1')?.stalledDiagnosis).toBeUndefined();

    // Switch to balanced via IPC handler -> requires 4 stagnant probes
    ipc.handlers?.onCommandSloSetSensitivity?.('balanced');
    for (let i = 0; i < 3; i += 1) {
      now += 20_000;
      daemon.checkStalled();
      await flushMicrotasks();
      expect(daemon.getSnapshots().find((s) => s.sessionId === 'sc-1')?.stalledDiagnosis).toBeUndefined();
    }

    now += 20_000;
    daemon.checkStalled();
    await flushMicrotasks();

    const amberSnap = daemon.getSnapshots().find((s) => s.sessionId === 'sc-1');
    expect(amberSnap?.liveState).toBe('executing_tool');
    expect(amberSnap?.stalledDiagnosis?.severity).toBe('suspect_amber');
    expect(notifySpy).not.toHaveBeenCalled();

    // Switching back to strict_deadlock_only immediately clears suspect_amber
    ipc.handlers?.onCommandSloSetSensitivity?.('strict_deadlock_only');
    expect(daemon.getSnapshots().find((s) => s.sessionId === 'sc-1')?.stalledDiagnosis).toBeUndefined();
  });

  it('escalates stopped_or_zombie after 1 confirmation probe and clears on suppress IPC + sensitivity off', async () => {
    let now = TS;
    const ipc = new CapturingIpc();
    const store = new CommandSloOverridesStore({ memoryOnly: true, now: () => now });
    const daemon = new LiveDaemon({
      ingestion: new NoopIngestion(),
      ipc,
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      commandSloOverridesStore: store,
      processProbe: {
        async probeCommand(): Promise<ProcessProbeResult> {
          return {
            verdict: 'waiting_io_or_input',
            blockingKind: 'stopped_or_zombie',
            pid: 9301,
            cpuPercent: 0,
            cpuTimeDeltaMs: 0,
          };
        },
      },
      now: () => now,
    });
    await daemon.start();
    CLEANUP.push(() => daemon.stop());

    daemon.handleBatch(commandBatch('z-1', 'python3 scripts/stopped.py', TS));

    // Probe 1 -> verifying
    now = TS + 65_000;
    daemon.checkStalled();
    await flushMicrotasks();
    expect(daemon.getSnapshots().find((s) => s.sessionId === 'z-1')?.liveState).toBe('executing_tool');

    // Probe 2 -> hard_stuck_red stalled
    now = TS + 71_000;
    daemon.checkStalled();
    await flushMicrotasks();
    const redSnap = daemon.getSnapshots().find((s) => s.sessionId === 'z-1');
    expect(redSnap?.liveState).toBe('stalled');
    expect(redSnap?.stalledDiagnosis?.severity).toBe('hard_stuck_red');

    // Suppress via IPC -> immediately clears diagnosis and restores executing_tool
    const suppressRes = await ipc.handlers?.onCommandSloSuppress?.({
      sessionId: 'z-1',
      commandKey: 'script:stopped.py',
      projectCwd: CWD,
      mode: 'whitelist_project',
    });
    expect(suppressRes?.ok).toBe(true);
    expect(suppressRes?.config.overrides).toHaveLength(1);

    const clearedSnap = daemon.getSnapshots().find((s) => s.sessionId === 'z-1');
    expect(clearedSnap?.liveState).toBe('executing_tool');
    expect(clearedSnap?.stalledDiagnosis).toBeUndefined();

    // Subsequent probes stay suppressed
    now = TS + 150_000;
    daemon.checkStalled();
    await flushMicrotasks();
    expect(daemon.getSnapshots().find((s) => s.sessionId === 'z-1')?.liveState).toBe('executing_tool');

    // Remove override + verify broadcast snapshot carries commandSloConfig
    const removeRes = await ipc.handlers?.onCommandSloRemoveOverride?.({ clearAll: true });
    expect(removeRes?.ok).toBe(true);
    expect(removeRes?.config.overrides).toEqual([]);
    const lastSnapshot = [...ipc.broadcasts].reverse().find((m) => m.type === 'snapshot');
    expect(lastSnapshot && lastSnapshot.type === 'snapshot' ? lastSnapshot.commandSloConfig : undefined).toEqual({
      sensitivity: 'strict_deadlock_only',
      overrides: [],
    });
  });

  it('auto-heals suspect_amber diagnosis when process resumes progress', async () => {
    let now = TS;
    let phase: 'amber' | 'healed' = 'amber';
    const ipc = new CapturingIpc();
    const store = new CommandSloOverridesStore({ memoryOnly: true, now: () => now });
    const daemon = new LiveDaemon({
      ingestion: new NoopIngestion(),
      ipc,
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      commandSloOverridesStore: store,
      processProbe: {
        async probeCommand(): Promise<ProcessProbeResult> {
          if (phase === 'amber') {
            return {
              verdict: 'waiting_io_or_input',
              blockingKind: 'network_established',
              pid: 9401,
              cpuPercent: 0,
              cpuTimeDeltaMs: 0,
              stdoutBytesDelta: 0,
            };
          }
          return {
            verdict: 'running',
            pid: 9401,
            cpuPercent: 30,
            cpuTimeDeltaMs: 250,
          };
        },
      },
      now: () => now,
    });
    await daemon.start();
    CLEANUP.push(() => daemon.stop());

    daemon.handleBatch(commandBatch('amb-heal', 'python3 scripts/slow_api.py', TS));

    now = TS + 250_000;
    daemon.checkStalled();
    await flushMicrotasks();
    expect(daemon.getSnapshots().find((s) => s.sessionId === 'amb-heal')?.stalledDiagnosis?.severity).toBe(
      'suspect_amber',
    );

    phase = 'healed';
    now = TS + 270_000;
    daemon.checkStalled();
    await flushMicrotasks();
    expect(daemon.getSnapshots().find((s) => s.sessionId === 'amb-heal')?.stalledDiagnosis).toBeUndefined();
    expect(daemon.getSnapshots().find((s) => s.sessionId === 'amb-heal')?.liveState).toBe('executing_tool');
  });
});
