import { readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { afterEach, describe, expect, it } from 'vitest';

import { SqliteTraceStore } from '../../packages/smartflow-adapters/storage/sqlite-store.js';
import { UnixSocketClient } from '../../src/adapters/ipc/unix-socket-client.js';
import { UnixSocketServer } from '../../src/adapters/ipc/unix-socket-server.js';
import {
  buildCorpusPoolFromFiles,
  MAX_CORPUS_TOTAL_CHARS,
} from '../../src/adapters/smartflow/workbench/corpus-and-targets.js';
import {
  clearRuleDocClauseCache,
  getRuleDocClauseCacheSizeForTesting,
} from '../../src/domain/distillation/index.js';
import {
  openReadOnlyDb,
  openReadWriteDb,
} from '../../src/adapters/smartflow/workbench/workbench-types.js';
import { LiveDaemon } from '../../src/app/live-daemon.js';
import { SessionEngine } from '../../src/domain/index.js';
import type {
  AssetWorkbenchPort,
  AssetWorkbenchSnapshot,
  IpcServerMessage,
  L2DiagnosisRequest,
  LiveFactsBatch,
  LiveIngestionPort,
  SemanticAnnotation,
  SemanticDiagnoserPort,
} from '../../src/ports/index.js';

const tempDirs: string[] = [];
const cleanupFns: Array<() => Promise<void> | void> = [];

async function makeTempDir(prefix = 'vigil-mem-hygiene-'): Promise<string> {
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
      throw new Error(`等待「${label}」超时（${timeoutMs}ms）`);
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
      citedFactIds: [],
      verificationStatus: 'degraded_offline',
      oneLineSummary: 'noop',
      createdAt: Date.now(),
    };
  }
}

function createFakeWorkbenchSnapshot(): AssetWorkbenchSnapshot {
  return {
    candidates: [],
    rejectedCandidates: [],
    distillPolicy: {
      strictness: 'standard',
      liveStripEnabled: true,
      autoDeliveryContractsEnabled: true,
      autoL2ScriptsEnabled: false,
      idleBudgetUsd: 0,
      idleBudgetEnabled: false,
    },
    legacyAuditFindings: [],
    idleBudgetStatus: {
      enabled: false,
      dailyBudgetUsd: 0,
      spentTodayUsd: 0,
      remainingUsd: 0,
      exhausted: false,
      dayKey: '2026-12-30',
    },
    livePrompts: [],
    unreadCandidateCount: 0,
    observability: {
      summary: {
        totalActive: 1,
        activeRulesCount: 1,
        activeSkillsCount: 0,
        activeHooksCount: 0,
        activeScriptsCount: 0,
        attentionCount: 0,
        hits7d: 0,
        reads7d: 0,
        violations7d: 0,
      },
      activeRules: [],
      auditRecords: [],
      generatedAt: 1_700_000_000_000,
    },
  };
}

function listIndexNames(db: DatabaseSync): Set<string> {
  const rows = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
    .all() as Array<{ name: string }>;
  return new Set(rows.map((r) => r.name));
}

function explainPlan(db: DatabaseSync, sql: string): string {
  const rows = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{ detail?: string }>;
  return rows.map((r) => r.detail ?? '').join(' | ');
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
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe('Track 1 daemon memory hygiene', () => {
  it('1. SqliteTraceStore creates covering timestamp indexes on fresh and upgraded DBs without temp B-Tree sorts', async () => {
    const dir = await makeTempDir();
    const freshPath = path.join(dir, 'fresh.db');
    const store = new SqliteTraceStore(freshPath);
    try {
      const indexes = listIndexNames(store.db);
      expect(indexes.has('idx_inv_ts')).toBe(true);
      expect(indexes.has('idx_signals_detected_at')).toBe(true);
      expect(indexes.has('idx_signals_type_detected')).toBe(true);

      const invPlan = explainPlan(
        store.db,
        'SELECT * FROM tool_invocations ORDER BY timestamp DESC LIMIT 100',
      );
      expect(invPlan).toContain('idx_inv_ts');
      expect(invPlan).not.toContain('USE TEMP B-TREE FOR ORDER BY');

      const sigPlan = explainPlan(
        store.db,
        'SELECT * FROM signals ORDER BY detected_at DESC LIMIT 100',
      );
      expect(sigPlan).toContain('idx_signals_detected_at');
      expect(sigPlan).not.toContain('USE TEMP B-TREE FOR ORDER BY');

      const sigTypePlan = explainPlan(
        store.db,
        "SELECT * FROM signals WHERE signal_type = 'loop' ORDER BY detected_at DESC LIMIT 100",
      );
      expect(sigTypePlan).toContain('idx_signals_type_detected');
      expect(sigTypePlan).not.toContain('USE TEMP B-TREE FOR ORDER BY');
    } finally {
      store.close();
    }

    // Simulate an existing DB created before the new indexes existed.
    const raw = new DatabaseSync(freshPath);
    try {
      raw.exec(`
        DROP INDEX IF EXISTS idx_inv_ts;
        DROP INDEX IF EXISTS idx_signals_detected_at;
        DROP INDEX IF EXISTS idx_signals_type_detected;
      `);
      const before = listIndexNames(raw);
      expect(before.has('idx_inv_ts')).toBe(false);
    } finally {
      raw.close();
    }

    const upgraded = new SqliteTraceStore(freshPath);
    try {
      const after = listIndexNames(upgraded.db);
      expect(after.has('idx_inv_ts')).toBe(true);
      expect(after.has('idx_signals_detected_at')).toBe(true);
      expect(after.has('idx_signals_type_detected')).toBe(true);
    } finally {
      upgraded.close();
    }
  });

  it('2. workbench-types.ts and sqlite-store.ts avoid PRAGMA temp_store = MEMORY', async () => {
    const wbSrc = readFileSync(
      path.join(process.cwd(), 'src/adapters/smartflow/workbench/workbench-types.ts'),
      'utf8',
    );
    const storeSrc = readFileSync(
      path.join(process.cwd(), 'packages/smartflow-adapters/storage/sqlite-store.ts'),
      'utf8',
    );
    expect(wbSrc).not.toContain('temp_store = MEMORY');
    expect(wbSrc).toContain('temp_store = DEFAULT');
    expect(storeSrc).not.toContain('temp_store = MEMORY');
    expect(storeSrc).toContain('temp_store = DEFAULT');

    const dir = await makeTempDir();
    const dbPath = path.join(dir, 'wb.db');
    const rwDb = openReadWriteDb(dbPath);
    try {
      const row = rwDb.prepare('PRAGMA temp_store').get() as { temp_store?: number };
      expect(row.temp_store).toBe(0);
    } finally {
      rwDb.close();
    }

    const roDb = openReadOnlyDb(dbPath);
    expect(roDb).toBeDefined();
    try {
      const row = roDb!.prepare('PRAGMA temp_store').get() as { temp_store?: number };
      expect(row.temp_store).toBe(0);
    } finally {
      roDb?.close();
    }
  });

  it('3. LiveDaemon clears pendingCompactionEnrichments on removeRecord/TTL and caps bounded session maps preserving active records', () => {
    let clock = 1_700_000_000_000;
    const daemon = new LiveDaemon({
      ingestion: new NoopIngestion(),
      ipc: new UnixSocketServer({ socketPath: path.join(os.tmpdir(), `unused-${Date.now()}.sock`) }),
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      runtimeStateStore: null,
      codexAppServerBridge: null,
      now: () => clock,
    });

    const internal = daemon as unknown as {
      records: Map<string, { key: string; sessionId: string; aliases: Set<string>; parentSessionId?: string; engine: SessionEngine; facts: unknown[]; liveState: string; lastActivityAt: number; isActive: boolean; cwd: string; projectName: string; agentType: string }>;
      pendingCompactionEnrichments: Map<string, Array<{ beaconTs: number; compaction: { triggerSource: string } }>>;
      sessionTitles: Map<string, string>;
      recordedSubagentKills: Map<string, number>;
      recordedKillAllByParent: Map<string, number>;
      restoredRuntimeSessions: Map<string, { source: string; lastActivityAt: number }>;
      removeRecord: (record: unknown, options?: { suppressBroadcast?: boolean; deferPrune?: boolean }) => void;
    };

    const activeRecord = {
      key: 'rec-active',
      sessionId: 'sess-active',
      aliases: new Set<string>(['alias-active']),
      parentSessionId: 'parent-active',
      engine: new SessionEngine(),
      facts: [],
      liveState: 'idle',
      lastActivityAt: clock,
      isActive: true,
      cwd: '/tmp/repo',
      projectName: 'repo',
      agentType: 'codex',
    };
    internal.records.set(activeRecord.key, activeRecord);

    // Seed pendingCompactionEnrichments: one expired (>5 min), one fresh, one tied to removed record.
    internal.pendingCompactionEnrichments.set('sess-expired', [
      { beaconTs: clock - 5 * 60_000 - 1, compaction: { triggerSource: 'harness_native' } },
    ]);
    internal.pendingCompactionEnrichments.set('sess-fresh', [
      { beaconTs: clock - 60_000, compaction: { triggerSource: 'harness_native' } },
    ]);
    internal.pendingCompactionEnrichments.set('sess-removed', [
      { beaconTs: clock, compaction: { triggerSource: 'harness_native' } },
    ]);
    internal.pendingCompactionEnrichments.set('alias-removed', [
      { beaconTs: clock, compaction: { triggerSource: 'harness_native' } },
    ]);

    internal.removeRecord(
      {
        ...activeRecord,
        key: 'rec-removed',
        sessionId: 'sess-removed',
        aliases: new Set<string>(['alias-removed']),
      },
      { suppressBroadcast: true, deferPrune: true },
    );
    expect(internal.pendingCompactionEnrichments.has('sess-removed')).toBe(false);
    expect(internal.pendingCompactionEnrichments.has('alias-removed')).toBe(false);

    // Overfill bounded maps with active key inserted FIRST (oldest), so pruning must skip it.
    internal.sessionTitles.set('sess-active', 'Active Title');
    internal.recordedSubagentKills.set('sess-active', clock);
    internal.recordedKillAllByParent.set('parent-active', clock);
    internal.restoredRuntimeSessions.set('sess-active', { source: 'codex', lastActivityAt: clock });

    for (let i = 0; i < 600; i += 1) {
      const id = `old-${i}`;
      internal.sessionTitles.set(id, `Title ${i}`);
      internal.recordedSubagentKills.set(id, clock - i);
      internal.recordedKillAllByParent.set(id, clock - i);
      internal.restoredRuntimeSessions.set(id, { source: 'codex', lastActivityAt: clock - i });
    }

    daemon.checkStalled();

    expect(internal.pendingCompactionEnrichments.has('sess-expired')).toBe(false);
    expect(internal.pendingCompactionEnrichments.has('sess-fresh')).toBe(true);

    expect(internal.sessionTitles.size).toBe(512);
    expect(internal.sessionTitles.get('sess-active')).toBe('Active Title');
    expect(internal.sessionTitles.has('old-0')).toBe(false);
    expect(internal.sessionTitles.has('old-599')).toBe(true);

    expect(internal.recordedSubagentKills.size).toBe(512);
    expect(internal.recordedSubagentKills.has('sess-active')).toBe(true);
    expect(internal.recordedSubagentKills.has('old-0')).toBe(false);

    expect(internal.recordedKillAllByParent.size).toBe(512);
    expect(internal.recordedKillAllByParent.has('parent-active')).toBe(true);
    expect(internal.recordedKillAllByParent.has('old-0')).toBe(false);

    expect(internal.restoredRuntimeSessions.size).toBe(512);
    expect(internal.restoredRuntimeSessions.has('sess-active')).toBe(true);
    expect(internal.restoredRuntimeSessions.has('old-0')).toBe(false);
  });

  it('4. subscribe omits duplicate distilledObservability on follow-up asset_candidates_update and unchanged broadcastSnapshot', async () => {
    const dir = await makeTempDir();
    const socketPath = path.join(dir, 'pulse.sock');
    const snapshot = createFakeWorkbenchSnapshot();
    let workbenchCalls = 0;
    const fakeWorkbench = {
      getWorkbenchSnapshot: () => {
        workbenchCalls += 1;
        return snapshot;
      },
      listCandidates: () => [],
    } as unknown as AssetWorkbenchPort;

    const daemon = new LiveDaemon({
      ingestion: new NoopIngestion(),
      ipc: new UnixSocketServer({ socketPath }),
      diagnoser: new NoopDiagnoser(),
      createEngine: () => new SessionEngine(),
      assetWorkbench: fakeWorkbench,
      homeDir: dir,
      vigilRoot: path.join(dir, '.vigil'),
      runtimeStateStore: null,
      codexAppServerBridge: null,
    });
    await daemon.start();
    cleanupFns.push(() => daemon.stop());

    const msgs: IpcServerMessage[] = [];
    const client = new UnixSocketClient({ socketPath, reconnect: false });
    client.onMessage((m) => msgs.push(m));
    await client.connect();
    cleanupFns.push(() => client.close());

    const snapMsg = await waitFor(
      () =>
        msgs.find(
          (m): m is Extract<IpcServerMessage, { type: 'snapshot' }> => m.type === 'snapshot',
        ),
      'initial snapshot',
    );
    const followUp = await waitFor(
      () =>
        msgs.find(
          (m): m is Extract<IpcServerMessage, { type: 'asset_candidates_update' }> =>
            m.type === 'asset_candidates_update',
        ),
      'initial asset_candidates_update',
    );

    expect(snapMsg.distilledObservability?.summary.totalActive).toBe(1);
    expect(followUp.distilledObservability).toBeUndefined();
    const callsAfterSubscribe = workbenchCalls;
    expect(callsAfterSubscribe).toBeGreaterThanOrEqual(1);

    // Repeat broadcastSnapshot with the exact same observability object reference must omit it.
    const internal = daemon as unknown as {
      assetWorkbenchSnapshotCache: AssetWorkbenchSnapshot | undefined;
      broadcastSnapshot: () => void;
    };
    internal.assetWorkbenchSnapshotCache = snapshot;
    const startIdx = msgs.length;
    internal.broadcastSnapshot();
    internal.broadcastSnapshot();

    await waitFor(
      () => msgs.slice(startIdx).filter((m) => m.type === 'snapshot').length >= 2,
      'two broadcast snapshots',
    );
    const broadcastSnaps = msgs
      .slice(startIdx)
      .filter((m): m is Extract<IpcServerMessage, { type: 'snapshot' }> => m.type === 'snapshot');
    expect(broadcastSnaps[0]?.distilledObservability?.summary.totalActive).toBe(1);
    expect(broadcastSnaps[1]?.distilledObservability).toBeUndefined();
  });

  it('5. buildCorpusPoolFromFiles deduplicates symlinks, caps total corpus size, and clearRuleDocClauseCache releases retained entries', async () => {
    const dir = await makeTempDir('vigil-corpus-cap-');
    const realFile = path.join(dir, 'rule-a.md');
    const linkFile = path.join(dir, 'rule-a-link.md');
    const bigFile = path.join(dir, 'rule-b.md');
    writeFileSync(realFile, '# Core Rule\n- Never run git push --force on main.\n', 'utf8');
    symlinkSync(realFile, linkFile);
    writeFileSync(bigFile, `${'x'.repeat(20_000)}\n`, 'utf8');

    const cache = new Map<string, string | null>();
    const pool = buildCorpusPoolFromFiles([realFile, linkFile, bigFile], cache, 1024);
    expect(pool.rawText.match(/Never run git push --force/gu)?.length).toBe(1);
    expect(pool.rawText.length).toBeLessThanOrEqual(1025);
    expect(MAX_CORPUS_TOTAL_CHARS).toBe(512 * 1024);

    clearRuleDocClauseCache();
    expect(getRuleDocClauseCacheSizeForTesting()).toBe(0);
  });
});
