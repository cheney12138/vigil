import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { readAntigravityConversations } from '../../src/adapters/antigravity/db-reader.js';
import { AntigravityLiveTailer } from '../../src/adapters/antigravity/live-tailer.js';
import { ClaudeCodeLiveTailer } from '../../src/adapters/claude-code/live-tailer.js';
import { CodexLiveTailer } from '../../src/adapters/codex/live-tailer.js';
import { CopilotLiveTailer } from '../../src/adapters/copilot/live-tailer.js';
import { DshLiveTailer } from '../../src/adapters/dsh/live-tailer.js';
import { PiLiveTailer } from '../../src/adapters/pi-jsonl/live-tailer.js';
import { WorkBuddyLiveTailer } from '../../src/adapters/workbuddy/live-tailer.js';
import { SmartFlowBackgroundSyncer } from '../../src/app/daemon/smartflow-syncer.js';
import { LiveDaemon } from '../../src/app/live-daemon.js';
import { SessionEngine } from '../../src/domain/index.js';
import type { FactEvent, SemanticAnnotation } from '../../src/domain/types.js';
import type {
  IpcServerHandlers,
  IpcServerMessage,
  IpcServerPort,
  L2DiagnosisRequest,
  LiveFactsBatch,
  LiveIngestionPort,
  SemanticDiagnoserPort,
} from '../../src/ports/index.js';

const tempDirs: string[] = [];

function makeTempDirSync(prefix = 'vigil-phase4-'): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

class StubIngestion implements LiveIngestionPort {
  onBatch: ((batch: LiveFactsBatch) => void) | undefined;
  async start(onBatch: (batch: LiveFactsBatch) => void): Promise<void> {
    this.onBatch = onBatch;
  }
  async stop(): Promise<void> {
    this.onBatch = undefined;
  }
}

class RecordingIpc implements IpcServerPort {
  readonly socketPath = '/tmp/vigil-phase4-stub.sock';
  readonly messages: IpcServerMessage[] = [];
  handlers: IpcServerHandlers | undefined;
  async start(handlers: IpcServerHandlers): Promise<void> {
    this.handlers = handlers;
  }
  broadcast(message: IpcServerMessage): void {
    this.messages.push(message);
  }
  async stop(): Promise<void> {
    this.handlers = undefined;
  }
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

function createSummariesDb(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id text PRIMARY KEY,
      title text,
      status text,
      not_fully_idle numeric,
      last_modified_time datetime,
      workspace_uris text,
      parent_conversation_id text,
      killed numeric
    );
  `);
  return db;
}

function agyTimestamp(date: Date): string {
  return date.toISOString().replace('T', ' ').replace('Z', '+00:00');
}

async function advanceAndAwaitNextSchedule(
  advanceMs: number,
  scheduledDelays: readonly number[],
  awaitNextSchedule: () => Promise<void>,
): Promise<void> {
  const prevLen = scheduledDelays.length;
  const waiter = awaitNextSchedule();
  vi.advanceTimersByTime(advanceMs);
  if (scheduledDelays.length === prevLen) {
    await waiter;
  }
}

describe('Phase 4: Syncer Compact Persistence, Tailer Adaptive Backoff & Broadcast Debounce', () => {
  it('SmartFlowBackgroundSyncer persists lastCompactAtMs across restarts, defers when busy, and skips re-run within 24h', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-13T12:00:00.000Z'));

    const dir = makeTempDirSync('vigil-compact-state-');
    const statePath = path.join(dir, 'maintenance-state.json');

    // 1) Busy on startup -> defers instead of compacting immediately, runs once idle
    let busy = true;
    const firstCalls: Array<readonly string[]> = [];
    const syncer1 = new SmartFlowBackgroundSyncer({
      maintenanceStatePath: statePath,
      startupCompactDelayMs: 60_000,
      isDaemonBusy: () => busy,
      runner: async (args) => {
        firstCalls.push(args);
        return JSON.stringify({ ok: true });
      },
    });
    syncer1.scheduleStartupCompactCheck();

    await vi.advanceTimersByTimeAsync(60_000);
    expect(firstCalls).toEqual([]);

    // Become idle before 5-minute busy deferral expires
    busy = false;
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    expect(firstCalls).toEqual([['compact', '--retain-days', '45', '--json']]);

    const persisted = JSON.parse(readFileSync(statePath, 'utf8')) as { lastCompactAtMs: number };
    expect(persisted.lastCompactAtMs).toBe(Date.now());
    syncer1.stop();

    // 2) Simulated restart within 24h (e.g. 2h later) -> does NOT re-run compact
    await vi.advanceTimersByTimeAsync(2 * 60 * 60 * 1000);
    const secondCalls: Array<readonly string[]> = [];
    const syncer2 = new SmartFlowBackgroundSyncer({
      maintenanceStatePath: statePath,
      startupCompactDelayMs: 60_000,
      isDaemonBusy: () => false,
      runner: async (args) => {
        secondCalls.push(args);
        return JSON.stringify({ ok: true });
      },
    });
    syncer2.scheduleStartupCompactCheck();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(secondCalls).toEqual([]);
    syncer2.stop();

    // 3) Simulated restart after >= 24h -> runs compact after startup delay
    await vi.advanceTimersByTimeAsync(22 * 60 * 60 * 1000 + 1);
    const thirdCalls: Array<readonly string[]> = [];
    const syncer3 = new SmartFlowBackgroundSyncer({
      maintenanceStatePath: statePath,
      startupCompactDelayMs: 1_000,
      isDaemonBusy: () => false,
      runner: async (args) => {
        thirdCalls.push(args);
        return JSON.stringify({ ok: true });
      },
    });
    syncer3.scheduleStartupCompactCheck();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(thirdCalls).toEqual([['compact', '--retain-days', '45', '--json']]);
    syncer3.stop();

    // 4) Corrupt maintenance-state.json falls back to 0 and triggers compact once idle
    writeFileSync(statePath, '{not-valid-json', 'utf8');
    const fourthCalls: Array<readonly string[]> = [];
    const syncer4 = new SmartFlowBackgroundSyncer({
      maintenanceStatePath: statePath,
      startupCompactDelayMs: 500,
      isDaemonBusy: () => false,
      runner: async (args) => {
        fourthCalls.push(args);
        return JSON.stringify({ ok: true });
      },
    });
    syncer4.scheduleStartupCompactCheck();
    await vi.advanceTimersByTimeAsync(500);
    expect(fourthCalls).toEqual([['compact', '--retain-days', '45', '--json']]);
    syncer4.stop();
  });

  it('Adaptive tailer backoff steps baseMs -> 3000ms -> 10000ms when idle and wakes immediately on watchFile / file growth', async () => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
    });
    vi.setSystemTime(new Date('2026-12-13T12:00:00.000Z'));

    const root = makeTempDirSync('vigil-backoff-claude-');
    const projDir = path.join(root, 'projects', '-tmp-demo');
    mkdirSync(projDir, { recursive: true });
    const sessionFile = path.join(projDir, 'sess-backoff.jsonl');
    writeFileSync(
      sessionFile,
      `${JSON.stringify({
        type: 'user',
        sessionId: 'sess-backoff',
        cwd: '/tmp/demo',
        timestamp: '2026-12-13T12:00:00Z',
        message: { role: 'user', content: 'start' },
      })}\n`,
      'utf8',
    );

    const scheduledDelays: number[] = [];
    let pendingScheduleResolve: (() => void) | undefined;
    const awaitNextSchedule = (): Promise<void> =>
      new Promise<void>((resolve) => {
        pendingScheduleResolve = resolve;
      });
    const originalSetTimeout = globalThis.setTimeout;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      fn: (...args: unknown[]) => void,
      delay?: number,
      ...args: unknown[]
    ) => {
      if (typeof delay === 'number') {
        scheduledDelays.push(delay);
        const resolve = pendingScheduleResolve;
        pendingScheduleResolve = undefined;
        resolve?.();
      }
      return originalSetTimeout(fn, delay, ...args);
    }) as typeof setTimeout);

    const batches: LiveFactsBatch[] = [];
    const tailer = new ClaudeCodeLiveTailer({
      claudeRoot: root,
      pollIntervalMs: 100,
      idleBackoffStartMs: 250,
    });

    await tailer.start((b) => batches.push(b));
    try {
      expect(batches).toHaveLength(1);
      // Initial timer uses base pollIntervalMs (100ms)
      expect(scheduledDelays.at(-1)).toBe(100);

      // t=100ms (< 250ms idle) -> 100ms
      await advanceAndAwaitNextSchedule(100, scheduledDelays, awaitNextSchedule);
      expect(scheduledDelays.at(-1)).toBe(100);

      // t=200ms (< 250ms idle) -> 100ms
      await advanceAndAwaitNextSchedule(100, scheduledDelays, awaitNextSchedule);
      expect(scheduledDelays.at(-1)).toBe(100);

      // t=300ms (>= 250ms idleBackoffStartMs) -> steps to 3000ms
      await advanceAndAwaitNextSchedule(100, scheduledDelays, awaitNextSchedule);
      expect(scheduledDelays.at(-1)).toBe(3_000);

      // t=3300ms (>= 500ms = 2 * idleBackoffStartMs) -> steps to 10000ms
      await advanceAndAwaitNextSchedule(3_000, scheduledDelays, awaitNextSchedule);
      expect(scheduledDelays.at(-1)).toBe(10_000);

      // Appending to file + watchFile() wakes immediately (0ms) and resets backoff to 100ms
      await appendFile(
        sessionFile,
        `${JSON.stringify({
          type: 'user',
          sessionId: 'sess-backoff',
          cwd: '/tmp/demo',
          timestamp: '2026-12-13T12:00:05Z',
          message: { role: 'user', content: 'wake up!' },
        })}\n`,
        'utf8',
      );
      await tailer.watchFile(sessionFile);
      expect(batches).toHaveLength(2);
      expect(scheduledDelays.at(-1)).toBe(0);

      // 0ms wake tick runs and schedules base 100ms again
      await advanceAndAwaitNextSchedule(0, scheduledDelays, awaitNextSchedule);
      expect(scheduledDelays.at(-1)).toBe(100);
    } finally {
      await tailer.stop();
    }

    // Verify all other tailers support the adaptive options & wake() cleanly
    const auxRoot = makeTempDirSync('vigil-backoff-aux-');
    const auxTailers = [
      new CodexLiveTailer({ codexRoot: auxRoot, pollIntervalMs: 100, idleBackoffStartMs: 250 }),
      new CopilotLiveTailer({ copilotRoot: auxRoot, pollIntervalMs: 100, idleBackoffStartMs: 250 }),
      new DshLiveTailer({ dshRoot: auxRoot, pollIntervalMs: 100, idleBackoffStartMs: 250 }),
      new PiLiveTailer({ sessionsRoot: auxRoot, pollIntervalMs: 100, idleBackoffStartMs: 250 }),
      new WorkBuddyLiveTailer({
        workBuddyRoot: auxRoot,
        pollIntervalMs: 100,
        idleBackoffStartMs: 250,
      }),
    ];
    for (const aux of auxTailers) {
      await aux.start(() => {});
      await advanceAndAwaitNextSchedule(100, scheduledDelays, awaitNextSchedule);
      await advanceAndAwaitNextSchedule(100, scheduledDelays, awaitNextSchedule);
      await advanceAndAwaitNextSchedule(100, scheduledDelays, awaitNextSchedule);
      expect(scheduledDelays.at(-1)).toBe(3_000);
      aux.wake();
      expect(scheduledDelays.at(-1)).toBe(0);
      await aux.stop();
    }
  });

  it('AntigravityLiveTailer skips reopening SQLite when db + wal mtime/size are unchanged yet still tails transcript.jsonl and backs off when idle', async () => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
    });
    vi.setSystemTime(new Date('2026-12-13T12:00:00.000Z'));

    const root = makeTempDirSync('vigil-agy-gate-');
    const convId = 'conv-gate-1';
    const logsDir = path.join(root, 'brain', convId, '.system_generated', 'logs');
    await mkdir(logsDir, { recursive: true });
    const transcriptPath = path.join(logsDir, 'transcript.jsonl');
    const dbPath = path.join(root, 'conversation_summaries.db');

    const db = createSummariesDb(dbPath);
    db.prepare(
      `INSERT INTO conversation_summaries
       (conversation_id, title, status, not_fully_idle, last_modified_time, workspace_uris, parent_conversation_id, killed)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      convId,
      'Gate Test',
      'CASCADE_RUN_STATUS_RUNNING',
      1,
      agyTimestamp(new Date()),
      JSON.stringify(['file:///tmp/agy-gate-proj']),
      '',
      0,
    );
    db.close();

    const makeStep = (idx: number, text: string): string =>
      JSON.stringify({
        step_index: idx,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: new Date(Date.now() + idx * 1000).toISOString(),
        content: text,
      });

    await writeFile(transcriptPath, `${makeStep(0, 'hello agy')}\n`, 'utf8');

    const scheduledDelays: number[] = [];
    let pendingScheduleResolve: (() => void) | undefined;
    const awaitNextSchedule = (): Promise<void> =>
      new Promise<void>((resolve) => {
        pendingScheduleResolve = resolve;
      });
    const originalSetTimeout = globalThis.setTimeout;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      fn: (...args: unknown[]) => void,
      delay?: number,
      ...args: unknown[]
    ) => {
      if (typeof delay === 'number') {
        scheduledDelays.push(delay);
        const resolve = pendingScheduleResolve;
        pendingScheduleResolve = undefined;
        resolve?.();
      }
      return originalSetTimeout(fn, delay, ...args);
    }) as typeof setTimeout);

    let dbReadCount = 0;
    const batches: LiveFactsBatch[] = [];
    const tailer = new AntigravityLiveTailer({
      antigravityRoot: root,
      dbPath,
      pollIntervalMs: 150,
      idleBackoffStartMs: 300,
      readConversations: (opts) => {
        dbReadCount += 1;
        return readAntigravityConversations(opts);
      },
    });

    await tailer.start((b) => batches.push(b));
    try {
      expect(dbReadCount).toBe(1);
      expect(batches).toHaveLength(1);
      expect(scheduledDelays.at(-1)).toBe(150);

      // Unchanged DB -> subsequent polls MUST skip reopening SQLite
      await tailer.pollOnce();
      await tailer.pollOnce();
      expect(dbReadCount).toBe(1);

      // Append to transcript.jsonl without touching DB -> SQLite still skipped, new line STILL tailed!
      await appendFile(transcriptPath, `${makeStep(1, 'second prompt')}\n`, 'utf8');
      await tailer.pollOnce();
      expect(dbReadCount).toBe(1);
      expect(batches).toHaveLength(2);
      expect(batches[1]!.events.some((e) => e.kind === 'user_prompt')).toBe(true);

      // Advance past idleBackoffStartMs (300ms) -> 3000ms -> 10000ms
      await advanceAndAwaitNextSchedule(150, scheduledDelays, awaitNextSchedule);
      await advanceAndAwaitNextSchedule(150, scheduledDelays, awaitNextSchedule);
      expect(scheduledDelays.at(-1)).toBe(3_000);

      await advanceAndAwaitNextSchedule(3_000, scheduledDelays, awaitNextSchedule);
      expect(scheduledDelays.at(-1)).toBe(10_000);

      // Update DB (status -> IDLE) -> stat gate detects change and reopens SQLite
      const writer = new DatabaseSync(dbPath);
      writer
        .prepare(`UPDATE conversation_summaries SET status = ?, not_fully_idle = ? WHERE conversation_id = ?`)
        .run('CASCADE_RUN_STATUS_IDLE', 0, convId);
      writer.close();

      await tailer.pollOnce();
      expect(dbReadCount).toBe(2);
      expect(batches).toHaveLength(3);
      const idleEvent = batches[2]!.events.find((e) => e.kind === 'lifecycle');
      expect(idleEvent?.kind === 'lifecycle' ? idleEvent.state : undefined).toBe('idle');
    } finally {
      await tailer.stop();
    }
  });

  it('LiveDaemon with broadcastDebounceMs: 80 coalesces rapid updates, flushes both A & B cleanly, and flushes waiting_user / stalled immediately', async () => {
    vi.useFakeTimers();
    let nowMs = 1_740_000_000_000;
    vi.setSystemTime(nowMs);

    const ipc = new RecordingIpc();
    const daemon = new LiveDaemon({
      ingestion: new StubIngestion(),
      ipc,
      diagnoser: new StubDiagnoser(),
      createEngine: () => new SessionEngine(),
      runtimeStateStore: null,
      codexAppServerBridge: null,
      broadcastDebounceMs: 80,
      stallTimeoutMs: 5_000,
      now: () => nowMs,
    });
    await daemon.start();

    try {
      const updateMessages = () =>
        ipc.messages.filter(
          (m): m is Extract<IpcServerMessage, { type: 'session_update' }> =>
            m.type === 'session_update',
        );

      // 1) Initial transition into executing_tool flushes immediately (state transition)
      daemon.handleBatch({
        sessionId: 'sess-a',
        agentType: 'claude-code',
        cwd: '/tmp/repo-a',
        sourcePath: '/tmp/repo-a.jsonl',
        reset: true,
        warnings: [],
        events: [
          {
            id: 'a-meta',
            parentId: null,
            ts: nowMs,
            kind: 'session_meta',
            sessionId: 'sess-a',
            cwd: '/tmp/repo-a',
            agentType: 'claude-code',
          },
          {
            id: 'a-prompt',
            parentId: 'a-meta',
            ts: nowMs + 1,
            kind: 'user_prompt',
            text: 'work on A',
          },
          {
            id: 'a-start-0',
            parentId: 'a-prompt',
            ts: nowMs + 2,
            kind: 'action_started',
            callId: 'a-call-0',
            tool: 'read_file',
            category: 'inspect',
          },
        ],
      });
      daemon.handleBatch({
        sessionId: 'sess-b',
        agentType: 'claude-code',
        cwd: '/tmp/repo-b',
        sourcePath: '/tmp/repo-b.jsonl',
        reset: true,
        warnings: [],
        events: [
          {
            id: 'b-meta',
            parentId: null,
            ts: nowMs,
            kind: 'session_meta',
            sessionId: 'sess-b',
            cwd: '/tmp/repo-b',
            agentType: 'claude-code',
          },
          {
            id: 'b-prompt',
            parentId: 'b-meta',
            ts: nowMs + 1,
            kind: 'user_prompt',
            text: 'work on B',
          },
          {
            id: 'b-start-0',
            parentId: 'b-prompt',
            ts: nowMs + 2,
            kind: 'action_started',
            callId: 'b-call-0',
            tool: 'read_file',
            category: 'inspect',
          },
        ],
      });
      expect(updateMessages()).toHaveLength(2);
      ipc.messages.length = 0;

      // 2) Rapid repeated executing_tool updates for Session A AND Session B within 80ms window
      for (let i = 1; i <= 4; i += 1) {
        nowMs += 10;
        vi.setSystemTime(nowMs);
        daemon.handleBatch({
          sessionId: 'sess-a',
          agentType: 'claude-code',
          cwd: '/tmp/repo-a',
          sourcePath: '/tmp/repo-a.jsonl',
          reset: false,
          warnings: [],
          events: [
            {
              id: `a-start-${i}`,
              parentId: `a-start-${i - 1}`,
              ts: nowMs,
              kind: 'action_started',
              callId: `a-call-${i}`,
              tool: 'read_file',
              category: 'inspect',
            },
          ],
        });
      }
      daemon.handleBatch({
        sessionId: 'sess-b',
        agentType: 'claude-code',
        cwd: '/tmp/repo-b',
        sourcePath: '/tmp/repo-b.jsonl',
        reset: false,
        warnings: [],
        events: [
          {
            id: 'b-start-1',
            parentId: 'b-start-0',
            ts: nowMs,
            kind: 'action_started',
            callId: 'b-call-1',
            tool: 'grep_search',
            category: 'inspect',
          },
        ],
      });

      // Debounced: 0 broadcasts before 80ms expires
      expect(updateMessages()).toHaveLength(0);

      // After 80ms: BOTH Session A (coalesced 4 -> 1) and Session B (1) flush cleanly!
      await vi.advanceTimersByTimeAsync(80);
      const flushed = updateMessages();
      expect(flushed).toHaveLength(2);
      expect(new Set(flushed.map((m) => m.session.sessionId))).toEqual(new Set(['sess-a', 'sess-b']));
      ipc.messages.length = 0;

      // 3) High-priority waiting_user flushes IMMEDIATELY (0ms)
      const prevEmitMs = nowMs;
      nowMs += 5;
      vi.setSystemTime(nowMs);
      daemon.handleBeacon({
        kind: 'ui_prompt_start',
        agentType: 'claude-code',
        sessionId: 'sess-a',
        sessionPath: '/tmp/repo-a.jsonl',
        cwd: '/tmp/repo-a',
        promptMessage: 'Approve command?',
        ts: nowMs,
      });
      expect(updateMessages()).toHaveLength(1);
      expect(updateMessages()[0]!.session.liveState).toBe('waiting_user');
      ipc.messages.length = 0;

      // 4) High-priority stalled flushes IMMEDIATELY (0ms)
      nowMs = prevEmitMs + 10_000;
      vi.setSystemTime(nowMs);
      daemon.checkStalled();
      const stalledBroadcast = updateMessages().find((m) => m.session.sessionId === 'sess-b');
      expect(stalledBroadcast).toBeDefined();
      expect(stalledBroadcast!.session.liveState).toBe('stalled');
    } finally {
      await daemon.stop();
    }
  });

  it('LiveDaemon preserves antigravity agentType when an evicted idle session wakes via incremental batch without session_meta', async () => {
    let nowMs = 1_740_000_000_000;
    const ipc = new RecordingIpc();
    const daemon = new LiveDaemon({
      ingestion: new StubIngestion(),
      ipc,
      diagnoser: new StubDiagnoser(),
      createEngine: () => new SessionEngine(),
      runtimeStateStore: null,
      codexAppServerBridge: null,
      broadcastDebounceMs: 0,
      now: () => nowMs,
    });

    await daemon.start();
    try {
      // 1) Initial replay with session_meta (antigravity) then settled idle
      daemon.handleBatch({
        sessionId: 'agy-wake-1',
        agentType: 'antigravity',
        cwd: '/tmp/agentBuild',
        sourcePath: '/tmp/agy-wake-1/transcript.jsonl',
        reset: true,
        warnings: [],
        events: [
          {
            id: 'meta-1',
            ts: nowMs,
            kind: 'session_meta',
            sessionId: 'agy-wake-1',
            agentType: 'antigravity',
            cwd: '/tmp/agentBuild',
          },
          {
            id: 'p-1',
            ts: nowMs + 10,
            kind: 'user_prompt',
            text: 'initial prompt',
          },
          {
            id: 'n-1',
            ts: nowMs + 20,
            kind: 'assistant_note',
            text: 'done',
            stopReason: 'stop',
          },
        ],
      });
      expect(daemon.getSnapshots().find((s) => s.sessionId === 'agy-wake-1')?.agentType).toBe(
        'antigravity',
      );

      // 2) Advance past 45m eviction threshold -> first checkStalled retires isActive, second evicts record while tailer keeps cursor
      nowMs += 50 * 60 * 1000;
      daemon.checkStalled();
      daemon.checkStalled();
      expect(daemon.getSnapshots().find((s) => s.sessionId === 'agy-wake-1')).toBeUndefined();

      // 3) Tailer emits incremental batch (reset: false, NO session_meta, batch.agentType = 'antigravity')
      nowMs += 5_000;
      daemon.handleBatch({
        sessionId: 'agy-wake-1',
        agentType: 'antigravity',
        cwd: '/tmp/agentBuild',
        sourcePath: '/tmp/agy-wake-1/transcript.jsonl',
        reset: false,
        warnings: [],
        events: [
          {
            id: 'p-2',
            ts: nowMs,
            kind: 'user_prompt',
            text: 'follow-up after sleep',
          },
        ],
      });

      const snap = daemon.getSnapshots().find((s) => s.sessionId === 'agy-wake-1');
      expect(snap).toBeDefined();
      expect(snap!.agentType).toBe('antigravity');
      expect(snap!.projection.agentType).toBe('antigravity');
      expect(snap!.projection.sessionId).toBe('agy-wake-1');
      const ws = daemon.getWorkspaces().find((w) => w.cwd === '/tmp/agentBuild');
      expect(ws?.agentTypes).toContain('antigravity');
      expect(ws?.agentTypes).not.toContain('unknown');
    } finally {
      await daemon.stop();
    }
  });

  it('LiveDaemon debounces lingering already-broadcast watch/alert sessions, flushes newly surfaced/escalated alerts immediately, and debounces repeated idle events', async () => {
    vi.useFakeTimers();
    let nowMs = 1_740_000_000_000;
    vi.setSystemTime(nowMs);

    const ipc = new RecordingIpc();
    const daemon = new LiveDaemon({
      ingestion: new StubIngestion(),
      ipc,
      diagnoser: new StubDiagnoser(),
      createEngine: () => new SessionEngine(),
      runtimeStateStore: null,
      codexAppServerBridge: null,
      broadcastDebounceMs: 150,
      now: () => nowMs,
    });
    await daemon.start();

    try {
      const updateMessages = () =>
        ipc.messages.filter(
          (m): m is Extract<IpcServerMessage, { type: 'session_update' }> =>
            m.type === 'session_update',
        );

      // Helper to inject controlled alerts on the session's engine projection
      let mockAlerts: Array<{ id: string; severity: 'watch' | 'alert'; resolved?: boolean }> = [];

      daemon.handleBatch({
        sessionId: 'sess-alert',
        agentType: 'claude-code',
        cwd: '/tmp/repo-alert',
        sourcePath: '/tmp/repo-alert.jsonl',
        reset: true,
        warnings: [],
        events: [
          { id: 'al-meta', parentId: null, ts: nowMs, kind: 'session_meta', sessionId: 'sess-alert', cwd: '/tmp/repo-alert', agentType: 'claude-code' },
          { id: 'al-p', parentId: 'al-meta', ts: nowMs + 1, kind: 'user_prompt', text: 'start' },
          { id: 'al-s0', parentId: 'al-p', ts: nowMs + 2, kind: 'action_started', callId: 'c0', tool: 'read_file', category: 'inspect' },
        ],
      });
      expect(updateMessages()).toHaveLength(1);
      ipc.messages.length = 0;

      // Wrap engine.getProjection to expose controlled alerts alongside the real projection
      const record = [...(daemon as unknown as { records: Map<string, { sessionId: string; engine: SessionEngine }> }).records.values()].find(
        (r) => r.sessionId === 'sess-alert',
      )!;
      const origGetProjection = record.engine.getProjection.bind(record.engine);
      vi.spyOn(record.engine, 'getProjection').mockImplementation(() => {
        const base = origGetProjection();
        return {
          ...base,
          alerts: mockAlerts.map((a) => ({
            id: a.id,
            code: 'context_pressure' as const,
            severity: a.severity,
            episodeId: base.episodes[0]?.id ?? 'ep-1',
            title: a.id,
            detail: a.id,
            factIds: [],
            metricValue: 1,
            threshold: 1,
            detectedAt: nowMs,
            ...(a.resolved === undefined ? {} : { resolved: a.resolved }),
          })),
        };
      });

      const sendToolStep = (idx: number) => {
        nowMs += 10;
        vi.setSystemTime(nowMs);
        daemon.handleBatch({
          sessionId: 'sess-alert',
          agentType: 'claude-code',
          cwd: '/tmp/repo-alert',
          sourcePath: '/tmp/repo-alert.jsonl',
          reset: false,
          warnings: [],
          events: [
            { id: `al-s${idx}`, parentId: `al-s${idx - 1}`, ts: nowMs, kind: 'action_started', callId: `c${idx}`, tool: 'read_file', category: 'inspect' },
          ],
        });
      };

      // 1) Newly surfaced watch alert -> MUST flush immediately (0ms)
      mockAlerts = [{ id: 'ctx-55', severity: 'watch' }];
      sendToolStep(1);
      expect(updateMessages()).toHaveLength(1);
      ipc.messages.length = 0;

      // 2) Lingering SAME watch alert during subsequent tool increments -> MUST debounce (150ms)!
      sendToolStep(2);
      sendToolStep(3);
      expect(updateMessages()).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(150);
      expect(updateMessages()).toHaveLength(1);
      ipc.messages.length = 0;

      // 3) Severity escalation (watch -> alert) on same alert id -> MUST flush immediately (0ms)
      mockAlerts = [{ id: 'ctx-55', severity: 'alert' }];
      sendToolStep(4);
      expect(updateMessages()).toHaveLength(1);
      ipc.messages.length = 0;

      // 4) Lingering escalated alert -> debounced again
      sendToolStep(5);
      expect(updateMessages()).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(150);
      expect(updateMessages()).toHaveLength(1);
      ipc.messages.length = 0;

      // 5) Transition into idle -> MUST flush immediately (0ms)
      mockAlerts = [];
      nowMs += 10;
      vi.setSystemTime(nowMs);
      daemon.handleBatch({
        sessionId: 'sess-alert',
        agentType: 'claude-code',
        cwd: '/tmp/repo-alert',
        sourcePath: '/tmp/repo-alert.jsonl',
        reset: false,
        warnings: [],
        events: [
          { id: 'al-idle-1', parentId: 'al-s5', ts: nowMs, kind: 'lifecycle', state: 'idle' },
        ],
      });
      expect(updateMessages()).toHaveLength(1);
      expect(updateMessages()[0]!.session.liveState).toBe('idle');
      ipc.messages.length = 0;

      // 6) Repeated idle event with no state change and no new alert -> MUST debounce!
      nowMs += 10;
      vi.setSystemTime(nowMs);
      daemon.handleBatch({
        sessionId: 'sess-alert',
        agentType: 'claude-code',
        cwd: '/tmp/repo-alert',
        sourcePath: '/tmp/repo-alert.jsonl',
        reset: false,
        warnings: [],
        events: [
          { id: 'al-idle-2', parentId: 'al-idle-1', ts: nowMs, kind: 'lifecycle', state: 'idle' },
        ],
      });
      expect(updateMessages()).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(150);
      expect(updateMessages()).toHaveLength(1);
    } finally {
      await daemon.stop();
    }
  });
});
