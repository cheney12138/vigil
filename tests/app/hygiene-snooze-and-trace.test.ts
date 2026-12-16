import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { HygieneSnoozeStore } from '../../src/adapters/hygiene/hygiene-snooze-store.js';
import { UnixSocketServer } from '../../src/adapters/ipc/unix-socket-server.js';
import { createImmuneTraceStore } from '../../src/adapters/smartflow/immune-trace-store.js';
import { ImmuneTraceCoordinator } from '../../src/app/daemon/immune-trace-coordinator.js';
import { LiveDaemon } from '../../src/app/live-daemon.js';
import { SessionEngine, evaluateSessionHygiene } from '../../src/domain/index.js';
import type {
  FactEvent,
  ImmuneCounterfactualResult,
  ImmuneRuleAuditStats,
  ImmuneTraceQueryOptions,
  ImmuneTraceRecord,
  ImmuneUserFeedback,
  SessionHygieneReport,
  WorkWave,
  WorkspaceSummary,
} from '../../src/domain/types.js';
import type {
  ImmuneTraceStorePort,
  IpcServerMessage,
  L2DiagnosisRequest,
  LiveFactsBatch,
  LiveIngestionPort,
  SemanticAnnotation,
  SemanticDiagnoserPort,
} from '../../src/ports/index.js';

const tempDirs: string[] = [];
const cleanupFns: Array<() => Promise<void> | void> = [];

function makeTempDir(prefix = 'vigil-hygiene-snooze-'): string {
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

class InMemoryImmuneTraceStore implements ImmuneTraceStorePort {
  private readonly records = new Map<string, ImmuneTraceRecord>();

  record(entry: ImmuneTraceRecord): void {
    if (!this.records.has(entry.traceId)) {
      this.records.set(entry.traceId, entry);
    }
  }

  getById(traceId: string): ImmuneTraceRecord | undefined {
    return this.records.get(traceId);
  }

  listRecent(options?: ImmuneTraceQueryOptions): readonly ImmuneTraceRecord[] {
    let list = [...this.records.values()];
    if (options?.sessionId !== undefined) {
      list = list.filter((r) => r.sessionId === options.sessionId);
    }
    if (options?.category !== undefined) {
      list = list.filter((r) => r.category === options.category);
    }
    if (options?.ruleId !== undefined) {
      list = list.filter((r) => r.ruleId === options.ruleId);
    }
    if (options?.sinceMs !== undefined) {
      list = list.filter((r) => r.timestamp >= options.sinceMs!);
    }
    list.sort((a, b) => b.timestamp - a.timestamp);
    return options?.limit !== undefined ? list.slice(0, options.limit) : list;
  }

  listPendingCounterfactuals(options?: {
    readonly olderThanMs?: number;
    readonly sessionId?: string;
    readonly limit?: number;
  }): readonly ImmuneTraceRecord[] {
    let list = [...this.records.values()].filter((r) => r.counterfactual.status === 'pending');
    if (options?.sessionId !== undefined) {
      list = list.filter((r) => r.sessionId === options.sessionId);
    }
    if (options?.olderThanMs !== undefined) {
      list = list.filter((r) => r.timestamp <= options.olderThanMs!);
    }
    list.sort((a, b) => a.timestamp - b.timestamp);
    return options?.limit !== undefined ? list.slice(0, options.limit) : list;
  }

  updateCounterfactual(traceId: string, result: ImmuneCounterfactualResult): boolean {
    const existing = this.records.get(traceId);
    if (existing === undefined) {
      return false;
    }
    this.records.set(traceId, {
      ...existing,
      counterfactual: result,
    });
    return true;
  }

  updateUserFeedback(
    traceId: string,
    feedback: ImmuneUserFeedback,
    note?: string,
    feedbackAt?: number,
  ): boolean {
    const existing = this.records.get(traceId);
    if (existing === undefined) {
      return false;
    }
    this.records.set(traceId, {
      ...existing,
      userFeedback: feedback,
      ...(note !== undefined ? { feedbackNote: note } : {}),
      ...(feedbackAt !== undefined ? { feedbackAt } : {}),
    });
    return true;
  }

  summarizeByRule(): readonly ImmuneRuleAuditStats[] {
    return [];
  }
}

async function sendIpcRequest(
  socketPath: string,
  payload: Record<string, unknown>,
  expectedType: string,
): Promise<IpcServerMessage> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath);
    socket.setEncoding('utf8');
    let buffer = '';
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`IPC 请求超时：${expectedType}`));
    }, 4000);

    socket.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });

    socket.on('data', (chunk: string) => {
      buffer += chunk;
      let idx = buffer.indexOf('\n');
      while (idx !== -1) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (line.length > 0) {
          const msg = JSON.parse(line) as IpcServerMessage;
          if (msg.type === expectedType) {
            clearTimeout(timer);
            socket.destroy();
            resolve(msg);
            return;
          }
        }
        idx = buffer.indexOf('\n');
      }
    });

    socket.on('connect', () => {
      socket.write(`${JSON.stringify(payload)}\n`);
    });
  });
}

async function openSubscriber(socketPath: string): Promise<{
  readonly messages: IpcServerMessage[];
  readonly waitForSnapshot: (
    predicate: (msg: Extract<IpcServerMessage, { type: 'snapshot' }>) => boolean,
  ) => Promise<Extract<IpcServerMessage, { type: 'snapshot' }>>;
  readonly waitForSessionUpdate: (
    predicate: (msg: Extract<IpcServerMessage, { type: 'session_update' }>) => boolean,
  ) => Promise<Extract<IpcServerMessage, { type: 'session_update' }>>;
  readonly close: () => void;
}> {
  const messages: IpcServerMessage[] = [];
  const waiters: Array<() => void> = [];
  const socket = createConnection(socketPath);
  socket.setEncoding('utf8');
  let buffer = '';

  const subscribeAck = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('订阅初始 snapshot 超时')), 4000);
    let acked = false;
    socket.once('error', (err) => {
      if (!acked) {
        clearTimeout(timer);
        reject(err);
      }
    });
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      let idx = buffer.indexOf('\n');
      while (idx !== -1) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (line.length > 0) {
          const msg = JSON.parse(line) as IpcServerMessage;
          messages.push(msg);
          for (const wake of waiters.splice(0)) {
            wake();
          }
          if (!acked && msg.type === 'snapshot') {
            acked = true;
            clearTimeout(timer);
            resolve();
          }
        }
        idx = buffer.indexOf('\n');
      }
    });
    socket.once('connect', () => {
      socket.write(`${JSON.stringify({ type: 'subscribe' })}\n`);
    });
  });

  await subscribeAck;

  return {
    messages,
    waitForSnapshot: (predicate) =>
      new Promise((resolve, reject) => {
        const check = (): Extract<IpcServerMessage, { type: 'snapshot' }> | undefined => {
          for (let i = messages.length - 1; i >= 0; i -= 1) {
            const msg = messages[i];
            if (msg?.type === 'snapshot' && predicate(msg)) {
              return msg;
            }
          }
          return undefined;
        };
        const hit = check();
        if (hit !== undefined) {
          resolve(hit);
          return;
        }
        const timer = setTimeout(() => {
          reject(new Error('等待匹配 snapshot 广播超时'));
        }, 4000);
        const listener = (): void => {
          const matched = check();
          if (matched !== undefined) {
            clearTimeout(timer);
            resolve(matched);
          } else {
            waiters.push(listener);
          }
        };
        waiters.push(listener);
      }),
    waitForSessionUpdate: (predicate) =>
      new Promise((resolve, reject) => {
        const check = (): Extract<IpcServerMessage, { type: 'session_update' }> | undefined => {
          for (let i = messages.length - 1; i >= 0; i -= 1) {
            const msg = messages[i];
            if (msg?.type === 'session_update' && predicate(msg)) {
              return msg;
            }
          }
          return undefined;
        };
        const hit = check();
        if (hit !== undefined) {
          resolve(hit);
          return;
        }
        const timer = setTimeout(() => {
          reject(new Error('等待匹配 session_update 广播超时'));
        }, 4000);
        const listener = (): void => {
          const matched = check();
          if (matched !== undefined) {
            clearTimeout(timer);
            resolve(matched);
          } else {
            waiters.push(listener);
          }
        };
        waiters.push(listener);
      }),
    close: () => socket.destroy(),
  };
}

function makeRolloverBatch(sessionId: string, cwd: string, baseTs: number): LiveFactsBatch {
  const pushTurn = (
    events: FactEvent[],
    opts: {
      readonly idx: number;
      readonly parentId: string;
      readonly ts: number;
      readonly prompt: string;
      readonly totalTokens: number;
      readonly text: string;
    },
  ): string => {
    const pId = `${sessionId}-p${opts.idx}`;
    const aStartId = `${sessionId}-a${opts.idx}s`;
    const aEndId = `${sessionId}-a${opts.idx}e`;
    const nId = `${sessionId}-n${opts.idx}`;
    const idleId = `${sessionId}-idle${opts.idx}`;
    events.push(
      {
        id: pId,
        parentId: opts.parentId,
        ts: opts.ts,
        kind: 'user_prompt',
        text: opts.prompt,
      },
      {
        id: aStartId,
        parentId: pId,
        ts: opts.ts + 100,
        kind: 'action_started',
        callId: `${sessionId}-c${opts.idx}`,
        tool: 'read_file',
        category: 'probe',
        targetPath: 'src/app.ts',
      },
      {
        id: aEndId,
        parentId: aStartId,
        ts: opts.ts + 250,
        kind: 'action_finished',
        callId: `${sessionId}-c${opts.idx}`,
        tool: 'read_file',
        isError: false,
      },
      {
        id: nId,
        parentId: aEndId,
        ts: opts.ts + 400,
        kind: 'assistant_note',
        text: opts.text,
        hasThinking: false,
        modelContextWindow: 200_000,
        totalTokens: opts.totalTokens,
        responseDurationMs: 2_000,
      },
      {
        id: idleId,
        parentId: nId,
        ts: opts.ts + 500,
        kind: 'lifecycle',
        state: 'idle',
      },
    );
    return idleId;
  };

  const events: FactEvent[] = [
    {
      id: `${sessionId}-meta`,
      parentId: null,
      ts: baseTs,
      kind: 'session_meta',
      sessionId,
      cwd,
      agentType: 'claude-code',
    },
  ];

  let prev = pushTurn(events, {
    idx: 1,
    parentId: `${sessionId}-meta`,
    ts: baseTs + 100,
    prompt: 'analyze large repo',
    totalTokens: 160_000,
    text: 'done 1',
  });

  const cmpId = `${sessionId}-cmp1`;
  events.push({
    id: cmpId,
    parentId: prev,
    ts: baseTs + 2_000,
    kind: 'compaction',
    tokensBefore: 160_000,
  });
  prev = cmpId;

  prev = pushTurn(events, {
    idx: 2,
    parentId: prev,
    ts: baseTs + 3_000,
    prompt: 'continue refactoring',
    totalTokens: 112_000,
    text: 'post-compaction floor still high',
  });
  prev = pushTurn(events, {
    idx: 3,
    parentId: prev,
    ts: baseTs + 4_000,
    prompt: 'step 3',
    totalTokens: 130_000,
    text: 'step 3 done',
  });
  prev = pushTurn(events, {
    idx: 4,
    parentId: prev,
    ts: baseTs + 5_000,
    prompt: 'step 4',
    totalTokens: 150_000,
    text: 'step 4 done',
  });
  pushTurn(events, {
    idx: 5,
    parentId: prev,
    ts: baseTs + 6_000,
    prompt: 'step 5',
    totalTokens: 170_000,
    text: 'still growing past grace turns',
  });

  return {
    sessionId,
    agentType: 'claude-code',
    cwd,
    sourcePath: join(cwd, `${sessionId}.jsonl`),
    events,
    warnings: [],
  };
}

function makeWorkspaceWithReport(
  hygiene: SessionHygieneReport,
  isRunning = false,
): WorkspaceSummary {
  const wave: WorkWave = {
    id: `wave:${hygiene.sessionId}:turn-${hygiene.turnCount}`,
    mode: 'single_turn',
    title: '上下文测试波次',
    summary: '测试',
    userPrompt: '继续',
    agentTypes: ['claude-code'],
    startedAt: 1_736_700_000_000,
    ...(isRunning ? {} : { endedAt: 1_736_700_010_000 }),
    isRunning,
    runningWorkerCount: isRunning ? 1 : 0,
    totalWorkerCount: 1,
    health: 'watch',
    evidenceLevel: 'verified_pass',
    actionCount: 1,
    mutationCount: 0,
    verifyPassCount: 1,
    verifyFailCount: 0,
    touchedFiles: ['src/app.ts'],
    inspectedFiles: [],
    primarySessionId: hygiene.sessionId,
    dominantPhase: 'verifying',
    microSteps: [],
    workers: [],
    sessionHygiene: hygiene,
  };

  return {
    id: `ws:${hygiene.sessionId}`,
    projectName: 'demo',
    cwd: '/workspace/demo',
    agentTypes: ['claude-code'],
    primarySessionId: hygiene.sessionId,
    isBusy: isRunning,
    activeWorkerCount: isRunning ? 1 : 0,
    totalSessionCount: 1,
    health: 'watch',
    lastActivityAt: 1_736_700_010_000,
    headline: '上下文测试',
    waves: [wave],
  };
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

describe('HygieneSnoozeStore & Daemon Snooze / Trace SSOT', () => {
  it('persists suppressions atomically, tolerates corrupt JSON, preserves peek counts, and prunes >14d entries', () => {
    const dir = makeTempDir();
    const filePath = join(dir, 'hygiene-snooze.json');
    let nowMs = 1_736_700_000_000;

    // 1. Corrupt file tolerance
    writeFileSync(filePath, '{corrupted json!!!', 'utf8');
    const store1 = new HygieneSnoozeStore({ filePath, now: () => nowMs });
    expect(store1.getMap().size).toBe(0);

    // 2. Write session snooze, stale entry (>14d), and completionPeekShown
    store1.setSnooze('sess-old', {
      mode: 'session',
      suppressedAt: nowMs - 15 * 86_400_000,
      suppressedAtTurn: 5,
      compactionCountAtSuppression: 0,
    });
    store1.recordCompletionPeekShown('sess-active', {
      turnCount: 12,
      compactionCount: 1,
      contextFillRatio: 0.85,
    });
    expect(store1.get('sess-old')).toBeUndefined();
    expect(store1.get('sess-active')?.completionPeekShownCount).toBe(1);
    expect(store1.get('sess-active')?.untilTurn).toBeUndefined();
    expect(store1.get('sess-active')?.untilTs).toBeUndefined();

    // Setting session snooze preserves existing completionPeekShownCount
    store1.setSnooze('sess-active', {
      mode: 'session',
      suppressedAtTurn: 12,
      suppressedContextRatio: 0.85,
      compactionCountAtSuppression: 1,
    });
    expect(store1.get('sess-active')?.mode).toBe('session');
    expect(store1.get('sess-active')?.completionPeekShownCount).toBe(1);

    // 3. Reload from disk after restart
    const rawJson = JSON.parse(readFileSync(filePath, 'utf8')) as { version: number };
    expect(rawJson.version).toBe(1);

    const store2 = new HygieneSnoozeStore({ filePath, now: () => nowMs });
    expect(store2.get('sess-active')?.mode).toBe('session');
    expect(store2.get('sess-active')?.completionPeekShownCount).toBe(1);

    // 4. Advance 15 days -> automatically pruned
    nowMs += 15 * 86_400_000;
    const store3 = new HygieneSnoozeStore({ filePath, now: () => nowMs });
    expect(store3.get('sess-active')).toBeUndefined();
    expect(store3.getMap().size).toBe(0);

    // 5. Clear removes entry
    store3.setSnooze('sess-clear', {
      mode: 'false_positive',
      suppressedAtTurn: 3,
      compactionCountAtSuppression: 0,
    });
    expect(store3.clear('sess-clear')).toBe(true);
    expect(store3.clear('sess-clear')).toBe(false);
    expect(store3.get('sess-clear')).toBeUndefined();
  });

  it('validates hygiene_snooze IPC fields and handles snooze, clear, peek cap, and false_positive feedback loop over LiveDaemon', async () => {
    const dir = makeTempDir('vigil-hygiene-ipc-');
    const homeDir = join(dir, 'home');
    const cwd = join(dir, 'project');
    const dbPath = join(homeDir, '.smartflow', 'trace.db');
    const snoozePath = join(homeDir, '.agentpulse', 'hygiene-snooze.json');
    const socketPath = join(dir, 'pulse.sock');
    const nowMs = Date.now() - 30_000;

    const store = createImmuneTraceStore({ dbPath });
    const ingestion = new ControlledIngestion();
    const ipc = new UnixSocketServer({ socketPath });

    const daemon = new LiveDaemon({
      ingestion,
      ipc,
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      homeDir,
      immuneTraceStore: store,
      hygieneSnoozeFilePath: snoozePath,
      runtimeStateStore: null,
      now: () => nowMs + 10_000,
    });

    await daemon.start();
    cleanupFns.push(async () => {
      await daemon.stop();
    });

    const sub = await openSubscriber(socketPath);
    cleanupFns.push(() => sub.close());

    ingestion.onBatch?.(makeRolloverBatch('sess-ipc-hyg', cwd, nowMs));

    // 1. First session_update broadcast surfaces completionPeek = true once; subsequent getWorkspaces() caps it to false
    const firstUpdate = await sub.waitForSessionUpdate(
      (msg) =>
        msg.workspaces?.[0]?.waves[0]?.sessionHygiene?.decision?.recommendedAction ===
        'new_session',
    );
    const firstHygiene = firstUpdate.workspaces?.[0]?.waves[0]?.sessionHygiene;
    expect(firstHygiene?.decision?.recommendedAction).toBe('new_session');
    expect(firstHygiene?.decision?.surfaces.completionPeek).toBe(true);
    expect(firstHygiene?.decision?.surfaces.settledCardCallout).toBe(true);
    const traceId = firstHygiene?.traceId;
    expect(traceId).toBeDefined();

    const secondWorkspaces = daemon.getWorkspaces();
    const secondHygiene = secondWorkspaces[0]?.waves[0]?.sessionHygiene;
    expect(secondHygiene?.decision?.surfaces.completionPeek).toBe(false);
    expect(secondHygiene?.decision?.surfaces.settledCardCallout).toBe(true);

    // 2. Reject invalid hygiene_snooze requests cleanly
    const badModeMsg = await sendIpcRequest(
      socketPath,
      {
        type: 'hygiene_snooze',
        requestId: 'req-bad-mode',
        sessionId: 'sess-ipc-hyg',
        mode: 'invalid_mode',
      },
      'hygiene_snooze_result',
    );
    expect(badModeMsg.type).toBe('hygiene_snooze_result');
    if (badModeMsg.type === 'hygiene_snooze_result') {
      expect(badModeMsg.ok).toBe(false);
      expect(badModeMsg.requestId).toBe('req-bad-mode');
    }

    // 3. Verify cooldown snooze triggers immediate broadcast & suppresses surfaces

    const cooldownRes = await sendIpcRequest(
      socketPath,
      {
        type: 'hygiene_snooze',
        requestId: 'req-cooldown',
        sessionId: 'sess-ipc-hyg',
        mode: 'cooldown',
      },
      'hygiene_snooze_result',
    );
    if (cooldownRes.type === 'hygiene_snooze_result') {
      expect(cooldownRes.ok).toBe(true);
      expect(cooldownRes.mode).toBe('cooldown');
    }

    const snoozedSnap = await sub.waitForSnapshot(
      (snap) =>
        snap.workspaces?.[0]?.waves[0]?.sessionHygiene?.decision?.suppressedReason ===
        'snoozed_by_user',
    );
    const snoozedDecision = snoozedSnap.workspaces?.[0]?.waves[0]?.sessionHygiene?.decision;
    expect(snoozedDecision?.surfaces.completionPeek).toBe(false);
    expect(snoozedDecision?.surfaces.settledCardCallout).toBe(false);
    expect(snoozedDecision?.surfaces.collapsedPill).toBe(false);
    expect(snoozedDecision?.surfaces.runningCardStrip).toBe(false);

    // 4. Verify clear restores callout (while completionPeek stays capped at 1)
    const clearRes = await sendIpcRequest(
      socketPath,
      {
        type: 'hygiene_snooze',
        requestId: 'req-clear',
        sessionId: 'sess-ipc-hyg',
        mode: 'clear',
      },
      'hygiene_snooze_result',
    );
    if (clearRes.type === 'hygiene_snooze_result') {
      expect(clearRes.ok).toBe(true);
    }

    const clearedSnap = await sub.waitForSnapshot(
      (snap) =>
        snap.workspaces?.[0]?.waves[0]?.sessionHygiene?.decision?.recommendedAction ===
        'new_session',
    );
    expect(
      clearedSnap.workspaces?.[0]?.waves[0]?.sessionHygiene?.decision?.surfaces.settledCardCallout,
    ).toBe(true);

    // 5. Clicking false_positive via immune_trace_feedback auto-mutes the session & broadcasts!
    const fbRes = await sendIpcRequest(
      socketPath,
      {
        type: 'immune_trace_feedback',
        requestId: 'req-fp',
        traceId,
        feedback: 'false_positive',
      },
      'immune_trace_feedback_result',
    );
    if (fbRes.type === 'immune_trace_feedback_result') {
      expect(fbRes.ok).toBe(true);
    }

    const fpSnap = await sub.waitForSnapshot(
      (snap) =>
        snap.workspaces?.[0]?.waves[0]?.sessionHygiene?.decision?.suppressedReason ===
        'false_positive_muted',
    );
    expect(
      fpSnap.workspaces?.[0]?.waves[0]?.sessionHygiene?.decision?.surfaces.settledCardCallout,
    ).toBe(false);

    // 6. Restart daemon pointing to same snoozePath -> false_positive_muted persists across restarts
    await daemon.stop();
    const restartedIngestion = new ControlledIngestion();
    const restartedIpc = new UnixSocketServer({ socketPath: join(dir, 'pulse-2.sock') });
    const restartedDaemon = new LiveDaemon({
      ingestion: restartedIngestion,
      ipc: restartedIpc,
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      homeDir,
      immuneTraceStore: store,
      hygieneSnoozeFilePath: snoozePath,
      runtimeStateStore: null,
      now: () => nowMs + 20_000,
    });
    await restartedDaemon.start();
    cleanupFns.push(async () => {
      await restartedDaemon.stop();
    });

    restartedIngestion.onBatch?.(makeRolloverBatch('sess-ipc-hyg', cwd, nowMs));
    const restartedWs = restartedDaemon.getWorkspaces();
    expect(restartedWs[0]?.waves[0]?.sessionHygiene?.decision?.suppressedReason).toBe(
      'false_positive_muted',
    );
    expect(restartedWs[0]?.waves[0]?.sessionHygiene?.decision?.surfaces.completionPeek).toBe(false);
    expect(restartedWs[0]?.waves[0]?.sessionHygiene?.decision?.surfaces.settledCardCallout).toBe(
      false,
    );
  });

  it('records P2 compact and P1/P0 rollover decisions with guidanceTier, dynamic thresholds, and outcomeCode', () => {
    const store = new InMemoryImmuneTraceStore();
    let nowMs = 1_736_700_100_000;
    const coordinator = new ImmuneTraceCoordinator({
      store,
      now: () => nowMs,
    });

    // 1. P2 compact (1M Claude 4.5 window, 89% fill, low floor) -> recorded even though level === 'watch'
    const compactReport = evaluateSessionHygiene({
      sessionId: 'sess-p2-compact',
      telemetry: {
        compactionCount: 4,
        latestContextTokens: 890_000,
        contextWindowTokens: 1_000_000,
        contextFillRatio: 0.89,
        postCompactionFloorTokens: 90_000,
        postCompactionFloorRatio: 0.09,
        recentCacheHitRatio: 0.96,
        activeWindowImageCount: 3,
        sessionAgeHours: 2.0,
        turnCount: 24,
        latencySampleCount: 4,
        hasMemoryDriftAlert: false,
        model: 'claude-opus-4-5',
      },
      isRunning: false,
      nowMs,
    });
    expect(compactReport.level).toBe('watch');
    expect(compactReport.decision?.recommendedAction).toBe('compact');

    // 2. Running silent -> must NOT record while running
    const runningSilentReport = evaluateSessionHygiene({
      sessionId: 'sess-running-silent',
      telemetry: {
        compactionCount: 1,
        latestContextTokens: 900_000,
        contextWindowTokens: 1_000_000,
        contextFillRatio: 0.9,
        postCompactionFloorTokens: 350_000,
        postCompactionFloorRatio: 0.35,
        sessionAgeHours: 1.5,
        turnCount: 18,
        latencySampleCount: 2,
        hasMemoryDriftAlert: false,
        model: 'claude-sonnet-4-6',
      },
      isRunning: true,
      nowMs,
    });
    expect(runningSilentReport.decision?.suppressedReason).toBe('running_silent');

    // 3. Settled P1 rollover with 1M window and high floor (520K / 52%)
    const rollover1MReport = evaluateSessionHygiene({
      sessionId: 'sess-p1-1m',
      telemetry: {
        compactionCount: 2,
        latestContextTokens: 850_000,
        contextWindowTokens: 1_000_000,
        contextFillRatio: 0.85,
        postCompactionFloorTokens: 520_000,
        postCompactionFloorRatio: 0.52,
        sessionAgeHours: 3.0,
        turnCount: 30,
        latencySampleCount: 4,
        hasMemoryDriftAlert: false,
        model: 'claude-opus-4-6',
      },
      isRunning: false,
      nowMs,
    });
    expect(rollover1MReport.decision?.recommendedAction).toBe('new_session');
    expect(rollover1MReport.decision?.guidanceTier).toBe('rollover_recommended');

    const decorated = coordinator.decorateWorkspacesWithHygieneTraces([
      makeWorkspaceWithReport(compactReport, false),
      makeWorkspaceWithReport(runningSilentReport, true),
      makeWorkspaceWithReport(rollover1MReport, false),
    ]);

    const compactTraceId = decorated[0]!.waves[0]!.sessionHygiene?.traceId;
    const runningTraceId = decorated[1]!.waves[0]!.sessionHygiene?.traceId;
    const rolloverTraceId = decorated[2]!.waves[0]!.sessionHygiene?.traceId;

    expect(compactTraceId).toBeDefined();
    expect(runningTraceId).toBeUndefined();
    expect(rolloverTraceId).toBeDefined();

    const compactTrace = store.getById(compactTraceId!);
    expect(compactTrace?.evidence.guidanceTier).toBe('compact_recoverable');
    expect(compactTrace?.evidence.thresholds).toEqual(compactReport.decision?.evidence.thresholds);
    expect(compactTrace?.counterfactual.outcomeCode).toBe('pending');

    const rolloverTrace = store.getById(rolloverTraceId!);
    expect(rolloverTrace?.evidence.guidanceTier).toBe('rollover_recommended');
    expect(rolloverTrace?.evidence.thresholds).toEqual(
      rollover1MReport.decision?.evidence.thresholds,
    );
    expect(rolloverTrace?.evidence.thresholds?.rolloverFloorRatio).toBeCloseTo(0.5, 4);

    // 4. Counterfactual settlement writes structured outcomeCode
    coordinator.settlePendingCounterfactuals({
      sessionId: 'sess-p2-compact',
      facts: [
        {
          id: 'cmp-ok',
          parentId: null,
          ts: nowMs + 5_000,
          kind: 'compaction',
          tokensBefore: 890_000,
        },
      ],
      nowMs: nowMs + 10_000,
    });
    expect(store.getById(compactTraceId!)?.counterfactual.outcomeCode).toBe('adopted_compacted');

    // 5. False positive feedback sets structured outcomeCode = 'false_positive'
    coordinator.submitFeedback(rolloverTraceId!, 'false_positive', '1M window ok');
    expect(store.getById(rolloverTraceId!)?.counterfactual.outcomeCode).toBe('false_positive');
  });
});
