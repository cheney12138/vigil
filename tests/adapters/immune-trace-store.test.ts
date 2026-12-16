import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  SqliteImmuneTraceStore,
  createImmuneTraceStore,
  defaultImmuneTraceDbPath,
  recordImmuneTraceBestEffort,
} from '../../src/adapters/smartflow/immune-trace-store.js';
import type { ImmuneTraceRecord } from '../../src/domain/types.js';

function makeTrace(overrides: Partial<ImmuneTraceRecord> = {}): ImmuneTraceRecord {
  return {
    traceId: 'trace-1',
    timestamp: 1_700_000_000_000,
    sessionId: 'sess-1',
    waveId: 'wave-1',
    agent: 'codex',
    projectKey: '/repo/project-a',
    ruleId: 'shadow_loop_breaker',
    category: 'immune_shadow',
    mode: 'shadow',
    evidence: {
      citedFactIds: ['fact-1', 'fact-2'],
      summary: 'Repeated failure on same error fingerprint',
      metrics: { consecutiveFailures: 3, windowMs: 12000 },
      thresholds: { minFailures: 3 },
      errorFingerprint: 'TS2345: Argument of type string is not assignable',
      commandNormalized: 'npm run typecheck',
      affectedFiles: ['src/index.ts'],
    },
    counterfactual: {
      status: 'pending',
    },
    userFeedback: 'none',
    ...overrides,
  };
}

describe('SqliteImmuneTraceStore & recordImmuneTraceBestEffort', () => {
  const tempDirs: string[] = [];
  let originalHome: string | undefined;

  beforeEach(() => {
    originalHome = process.env['HOME'];
  });

  afterEach(() => {
    if (originalHome === undefined) {
      delete process.env['HOME'];
    } else {
      process.env['HOME'] = originalHome;
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir !== undefined) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  function makeTempDir(prefix = 'immune-trace-test-'): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it('creates schema & indexes, records entries, reads back by traceId, and ignores duplicate traceId idempotently', () => {
    const dir = makeTempDir();
    const dbPath = join(dir, 'nested', 'trace.db');
    const store = createImmuneTraceStore({ dbPath });

    const first = makeTrace({
      traceId: 'trace-dup-1',
      feedbackNote: 'initial note',
      feedbackAt: 1_700_000_005_000,
      userFeedback: 'helpful',
    });
    const duplicate = makeTrace({
      traceId: 'trace-dup-1',
      timestamp: 1_700_000_999_000,
      sessionId: 'sess-other',
      ruleId: 'shadow_unverified_stop',
      evidence: {
        citedFactIds: ['fact-99'],
        summary: 'Should not overwrite existing row',
      },
    });

    store.record(first);
    store.record(duplicate);

    const loaded = store.getById('trace-dup-1');
    expect(loaded).toEqual(first);
    expect(store.getById('non-existent')).toBeUndefined();

    // Verify expected SQLite indexes were created
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const indexRows = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'immune_traces'",
        )
        .all() as Array<{ readonly name: string }>;
      const indexNames = indexRows.map((row) => row.name);
      expect(indexNames).toContain('idx_immune_traces_rule_ts');
      expect(indexNames).toContain('idx_immune_traces_session_ts');
      expect(indexNames).toContain('idx_immune_traces_cf_status');
    } finally {
      db.close();
    }
  });

  it('supports multi-dimensional filtering and ordering in listRecent', () => {
    const dir = makeTempDir();
    const dbPath = join(dir, 'trace.db');
    const store = new SqliteImmuneTraceStore({ dbPath });

    store.record(
      makeTrace({
        traceId: 't-1',
        timestamp: 1000,
        sessionId: 's-a',
        ruleId: 'shadow_loop_breaker',
        category: 'immune_shadow',
        counterfactual: { status: 'pending' },
      }),
    );
    store.record(
      makeTrace({
        traceId: 't-2',
        timestamp: 2000,
        sessionId: 's-a',
        ruleId: 'shadow_unverified_stop',
        category: 'immune_shadow',
        counterfactual: { status: 'confirmed_waste', extraWastedMs: 5000 },
      }),
    );
    store.record(
      makeTrace({
        traceId: 't-3',
        timestamp: 3000,
        sessionId: 's-b',
        ruleId: 'shadow_loop_breaker',
        category: 'anomaly',
        counterfactual: { status: 'confirmed_waste', extraWastedMs: 2500 },
      }),
    );
    store.record(
      makeTrace({
        traceId: 't-4',
        timestamp: 4000,
        sessionId: 's-a',
        ruleId: 'shadow_loop_breaker',
        category: 'immune_shadow',
        counterfactual: { status: 'confirmed_waste', extraWastedMs: 3000 },
      }),
    );

    const allDesc = store.listRecent();
    expect(allDesc.map((r) => r.traceId)).toEqual(['t-4', 't-3', 't-2', 't-1']);

    const byRuleAndCategory = store.listRecent({
      ruleId: 'shadow_loop_breaker',
      category: 'immune_shadow',
    });
    expect(byRuleAndCategory.map((r) => r.traceId)).toEqual(['t-4', 't-1']);

    const bySessionStatusSince = store.listRecent({
      sessionId: 's-a',
      status: 'confirmed_waste',
      sinceMs: 2500,
    });
    expect(bySessionStatusSince.map((r) => r.traceId)).toEqual(['t-4']);

    const limited = store.listRecent({ limit: 2 });
    expect(limited.map((r) => r.traceId)).toEqual(['t-4', 't-3']);
  });

  it('lists pending counterfactuals in ascending timestamp order and updates counterfactual state', () => {
    const dir = makeTempDir();
    const dbPath = join(dir, 'trace.db');
    const store = new SqliteImmuneTraceStore({ dbPath });

    store.record(makeTrace({ traceId: 'p-3', timestamp: 3000, sessionId: 's-1' }));
    store.record(makeTrace({ traceId: 'p-1', timestamp: 1000, sessionId: 's-1' }));
    store.record(makeTrace({ traceId: 'p-2', timestamp: 2000, sessionId: 's-2' }));
    store.record(
      makeTrace({
        traceId: 'done-1',
        timestamp: 500,
        sessionId: 's-1',
        counterfactual: { status: 'self_recovered', evaluatedAt: 900 },
      }),
    );

    expect(store.listPendingCounterfactuals().map((r) => r.traceId)).toEqual([
      'p-1',
      'p-2',
      'p-3',
    ]);

    expect(
      store.listPendingCounterfactuals({ olderThanMs: 2500, sessionId: 's-1' }).map((r) => r.traceId),
    ).toEqual(['p-1']);

    expect(store.listPendingCounterfactuals({ limit: 2 }).map((r) => r.traceId)).toEqual([
      'p-1',
      'p-2',
    ]);

    const updated = store.updateCounterfactual('p-1', {
      status: 'confirmed_waste',
      evaluatedAt: 5000,
      extraFailureSteps: 2,
      extraWastedMs: 14_000,
      note: 'Subsequent turns repeated same TS2345 failure twice',
    });
    expect(updated).toBe(true);
    expect(store.updateCounterfactual('missing-id', { status: 'inconclusive' })).toBe(false);

    const reloaded = store.getById('p-1');
    expect(reloaded?.counterfactual).toEqual({
      status: 'confirmed_waste',
      evaluatedAt: 5000,
      extraFailureSteps: 2,
      extraWastedMs: 14_000,
      note: 'Subsequent turns repeated same TS2345 failure twice',
    });

    expect(store.listPendingCounterfactuals().map((r) => r.traceId)).toEqual(['p-2', 'p-3']);
  });

  it('writes and overwrites user feedback cleanly', () => {
    const dir = makeTempDir();
    const dbPath = join(dir, 'trace.db');
    const store = new SqliteImmuneTraceStore({ dbPath });

    store.record(makeTrace({ traceId: 'fb-1' }));

    expect(store.updateUserFeedback('missing-id', 'helpful', 'great', 1000)).toBe(false);

    expect(store.updateUserFeedback('fb-1', 'helpful', 'Caught loop early', 12_345)).toBe(true);
    let record = store.getById('fb-1');
    expect(record?.userFeedback).toBe('helpful');
    expect(record?.feedbackNote).toBe('Caught loop early');
    expect(record?.feedbackAt).toBe(12_345);

    // Overwrite feedback and clear note when omitted
    expect(store.updateUserFeedback('fb-1', 'false_positive', undefined, 23_456)).toBe(true);
    record = store.getById('fb-1');
    expect(record?.userFeedback).toBe('false_positive');
    expect(record?.feedbackNote).toBeUndefined();
    expect(record?.feedbackAt).toBe(23_456);
  });

  it('computes summarizeByRule precision, falsePositiveRate, savedMs, and graduation threshold accurately', () => {
    const dir = makeTempDir();
    const dbPath = join(dir, 'trace.db');
    const store = new SqliteImmuneTraceStore({ dbPath });

    // 1) Graduated rule: 10 hits, 10 confirmed_waste (100% precision, 0% FP)
    for (let i = 0; i < 10; i += 1) {
      store.record(
        makeTrace({
          traceId: `grad-${i}`,
          timestamp: 10_000 + i,
          ruleId: 'rule_graduated',
          category: 'immune_shadow',
          counterfactual: {
            status: 'confirmed_waste',
            extraWastedMs: 1000,
          },
          // One also has helpful feedback -> must NOT double count pos
          userFeedback: i === 0 ? 'helpful' : 'none',
        }),
      );
    }

    // 2) Insufficient sample size: 9 hits, 100% precision, 0% FP -> NOT ready
    for (let i = 0; i < 9; i += 1) {
      store.record(
        makeTrace({
          traceId: `small-${i}`,
          timestamp: 20_000 + i,
          ruleId: 'rule_small_sample',
          category: 'immune_shadow',
          counterfactual: {
            status: 'confirmed_waste',
            extraWastedMs: 500,
          },
        }),
      );
    }

    // 3) False-positive rate exceeded: 10 hits, 9 confirmed_waste + 1 confirmed_waste overridden by false_positive
    //    -> neg = 1, pos = 9 => precision = 0.9, falsePositiveRate = 0.1 > 0.02 -> NOT ready
    //    -> totalEstimatedSavedMs must exclude the false_positive record!
    for (let i = 0; i < 10; i += 1) {
      store.record(
        makeTrace({
          traceId: `fp-${i}`,
          timestamp: 30_000 + i,
          ruleId: 'rule_fp_exceeded',
          category: 'immune_shadow',
          counterfactual: {
            status: 'confirmed_waste',
            extraWastedMs: 2000,
          },
          userFeedback: i === 9 ? 'false_positive' : 'none',
        }),
      );
    }

    // 4) Precision below 0.90 without user false positive: 10 hits, 8 confirmed_waste + 2 self_recovered
    //    -> precision = 0.8 < 0.9, falsePositiveRate = 0 <= 0.02 -> NOT ready
    for (let i = 0; i < 10; i += 1) {
      store.record(
        makeTrace({
          traceId: `lowprec-${i}`,
          timestamp: 40_000 + i,
          ruleId: 'rule_low_precision',
          category: 'anomaly',
          counterfactual: {
            status: i < 8 ? 'confirmed_waste' : 'self_recovered',
            extraWastedMs: i < 8 ? 300 : 0,
          },
        }),
      );
    }

    // 5) Pending / inconclusive only: precisionRate should be null
    store.record(
      makeTrace({
        traceId: 'pend-1',
        timestamp: 50_000,
        ruleId: 'rule_pending_only',
        category: 'hygiene',
        counterfactual: { status: 'pending' },
      }),
    );

    const summary = store.summarizeByRule();
    // Ordered by totalHits DESC, ruleId ASC
    expect(summary.map((s) => s.ruleId)).toEqual([
      'rule_fp_exceeded',
      'rule_graduated',
      'rule_low_precision',
      'rule_small_sample',
      'rule_pending_only',
    ]);

    const graduated = summary.find((s) => s.ruleId === 'rule_graduated');
    expect(graduated).toEqual({
      ruleId: 'rule_graduated',
      category: 'immune_shadow',
      totalHits: 10,
      confirmedWaste: 10,
      selfRecovered: 0,
      inconclusive: 0,
      pending: 0,
      helpfulFeedback: 1,
      falsePositiveFeedback: 0,
      precisionRate: 1,
      falsePositiveRate: 0,
      readyForGraduation: true,
      totalEstimatedSavedMs: 10_000,
    });

    const smallSample = summary.find((s) => s.ruleId === 'rule_small_sample');
    expect(smallSample?.readyForGraduation).toBe(false);
    expect(smallSample?.precisionRate).toBe(1);

    const fpExceeded = summary.find((s) => s.ruleId === 'rule_fp_exceeded');
    expect(fpExceeded?.precisionRate).toBe(0.9);
    expect(fpExceeded?.falsePositiveRate).toBe(0.1);
    expect(fpExceeded?.readyForGraduation).toBe(false);
    expect(fpExceeded?.totalEstimatedSavedMs).toBe(18_000); // 9 * 2000, excluding FP

    const lowPrecision = summary.find((s) => s.ruleId === 'rule_low_precision');
    expect(lowPrecision?.precisionRate).toBe(0.8);
    expect(lowPrecision?.falsePositiveRate).toBe(0);
    expect(lowPrecision?.readyForGraduation).toBe(false);

    const pendingOnly = summary.find((s) => s.ruleId === 'rule_pending_only');
    expect(pendingOnly?.precisionRate).toBeNull();
    expect(pendingOnly?.falsePositiveRate).toBe(0);
    expect(pendingOnly?.readyForGraduation).toBe(false);

    // sinceMs filter
    const filteredSummary = store.summarizeByRule({ sinceMs: 45_000 });
    expect(filteredSummary.map((s) => s.ruleId)).toEqual(['rule_pending_only']);
  });

  it('truncates oversized evidence fields and keeps total evidence JSON within 8192 bytes', () => {
    const dir = makeTempDir();
    const dbPath = join(dir, 'trace.db');
    const store = new SqliteImmuneTraceStore({ dbPath });

    const hugeFactIds = Array.from({ length: 35 }, (_, idx) => `fact-${idx}-${'x'.repeat(400)}`);
    const hugeFiles = Array.from({ length: 30 }, (_, idx) => `/very/long/path/${idx}/${'a'.repeat(400)}.ts`);
    const hugeSummary = '错'.repeat(1200);
    const hugeFingerprint = 'E'.repeat(500);
    const hugeCommand = 'npm test -- ' + 'arg '.repeat(120);

    store.record(
      makeTrace({
        traceId: 'huge-evidence',
        evidence: {
          citedFactIds: hugeFactIds,
          summary: hugeSummary,
          errorFingerprint: hugeFingerprint,
          commandNormalized: hugeCommand,
          affectedFiles: hugeFiles,
          metrics: { blob: 'm'.repeat(240), count: 99 },
          thresholds: { limit: 3 },
        },
      }),
    );

    const loaded = store.getById('huge-evidence');
    expect(loaded).toBeDefined();
    expect(loaded!.evidence.summary.length).toBeLessThanOrEqual(600);
    expect(loaded!.evidence.citedFactIds.length).toBeLessThanOrEqual(20);
    expect((loaded!.evidence.affectedFiles ?? []).length).toBeLessThanOrEqual(20);
    if (loaded!.evidence.errorFingerprint !== undefined) {
      expect(loaded!.evidence.errorFingerprint.length).toBeLessThanOrEqual(240);
    }
    if (loaded!.evidence.commandNormalized !== undefined) {
      expect(loaded!.evidence.commandNormalized.length).toBeLessThanOrEqual(240);
    }

    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const row = db
        .prepare('SELECT evidence_json FROM immune_traces WHERE trace_id = ?')
        .get('huge-evidence') as { readonly evidence_json: string };
      expect(Buffer.byteLength(row.evidence_json, 'utf8')).toBeLessThanOrEqual(8192);
    } finally {
      db.close();
    }
  });

  it('enforces fail-open on bad paths and isolates default ~/.smartflow/trace.db under VITEST', () => {
    const fakeHome = makeTempDir('immune-home-');
    process.env['HOME'] = fakeHome;
    const smartflowDir = join(fakeHome, '.smartflow');
    mkdirSync(smartflowDir, { recursive: true });
    const defaultDb = defaultImmuneTraceDbPath();
    expect(defaultDb).toBe(join(fakeHome, '.smartflow', 'trace.db'));

    // 1. Default dbPath omitted in VITEST -> must skip without touching ~/.smartflow/trace.db
    expect(() =>
      recordImmuneTraceBestEffort(makeTrace({ traceId: 'vitest-isolated' })),
    ).not.toThrow();
    expect(existsSync(defaultDb)).toBe(false);

    const defaultStore = new SqliteImmuneTraceStore();
    expect(() => defaultStore.record(makeTrace({ traceId: 'vitest-isolated-2' }))).not.toThrow();
    expect(defaultStore.getById('vitest-isolated-2')).toBeUndefined();
    expect(defaultStore.listRecent()).toEqual([]);
    expect(defaultStore.listPendingCounterfactuals()).toEqual([]);
    expect(defaultStore.updateCounterfactual('vitest-isolated-2', { status: 'confirmed_waste' })).toBe(
      false,
    );
    expect(defaultStore.updateUserFeedback('vitest-isolated-2', 'helpful')).toBe(false);
    expect(defaultStore.summarizeByRule()).toEqual([]);
    expect(existsSync(defaultDb)).toBe(false);

    // 2. Non-existent parent directory for recordImmuneTraceBestEffort -> fail-open, does not create dir
    const missingParentDb = join(fakeHome, 'missing-dir', 'trace.db');
    expect(() =>
      recordImmuneTraceBestEffort(makeTrace({ traceId: 'no-dir' }), missingParentDb),
    ).not.toThrow();
    expect(existsSync(join(fakeHome, 'missing-dir'))).toBe(false);

    // 3. Unwritable / corrupt db target -> fail-open, never throws
    const notADirFile = join(fakeHome, 'regular-file');
    writeFileSync(notADirFile, 'not a sqlite db', 'utf8');
    expect(() =>
      recordImmuneTraceBestEffort(makeTrace({ traceId: 'bad-path' }), join(notADirFile, 'trace.db')),
    ).not.toThrow();
    expect(() =>
      recordImmuneTraceBestEffort(makeTrace({ traceId: 'corrupt-file' }), notADirFile),
    ).not.toThrow();

    // 4. Explicit valid dbPath with existing parent dir -> writes cleanly
    const explicitDb = join(smartflowDir, 'explicit-trace.db');
    recordImmuneTraceBestEffort(makeTrace({ traceId: 'best-effort-ok' }), explicitDb);
    const reader = new SqliteImmuneTraceStore({ dbPath: explicitDb });
    expect(reader.getById('best-effort-ok')?.traceId).toBe('best-effort-ok');
  });

  it('persists and restores guidanceTier and outcomeCode across SQLite reopen and migrates legacy tables safely', () => {
    const dir = makeTempDir('immune-hygiene-roundtrip-');
    const dbPath = join(dir, 'trace.db');

    // 1. Fresh DB round-trip across reopen
    const writer = new SqliteImmuneTraceStore({ dbPath });
    writer.record(
      makeTrace({
        traceId: 'hyg-rt-1',
        category: 'hygiene',
        ruleId: 'context_fill_high',
        evidence: {
          citedFactIds: [],
          summary: '建议 /compact',
          guidanceTier: 'compact_recoverable',
          thresholds: { compactFillRatio: 0.85, rolloverFloorRatio: 0.5 },
        },
        counterfactual: {
          status: 'pending',
          outcomeCode: 'pending',
        },
      }),
    );

    const reopened1 = new SqliteImmuneTraceStore({ dbPath });
    const initial = reopened1.getById('hyg-rt-1');
    expect(initial?.evidence.guidanceTier).toBe('compact_recoverable');
    expect(initial?.counterfactual.outcomeCode).toBe('pending');

    expect(
      reopened1.updateCounterfactual('hyg-rt-1', {
        status: 'confirmed_waste',
        outcomeCode: 'adopted_compacted',
        evaluatedAt: 1_700_000_050_000,
        note: 'compacted',
      }),
    ).toBe(true);

    const reopened2 = new SqliteImmuneTraceStore({ dbPath });
    const settled = reopened2.getById('hyg-rt-1');
    expect(settled?.evidence.guidanceTier).toBe('compact_recoverable');
    expect(settled?.counterfactual.status).toBe('confirmed_waste');
    expect(settled?.counterfactual.outcomeCode).toBe('adopted_compacted');

    // 2. Legacy DB without cf_outcome_code column
    const legacyDbPath = join(dir, 'legacy-trace.db');
    const rawDb = new DatabaseSync(legacyDbPath);
    try {
      rawDb.exec(`
        CREATE TABLE immune_traces (
          trace_id               TEXT PRIMARY KEY,
          timestamp              INTEGER NOT NULL,
          session_id             TEXT NOT NULL,
          wave_id                TEXT,
          agent                  TEXT NOT NULL,
          project_key            TEXT,
          rule_id                TEXT NOT NULL,
          category               TEXT NOT NULL,
          mode                   TEXT NOT NULL,
          evidence_json          TEXT NOT NULL,
          cf_status              TEXT NOT NULL DEFAULT 'pending',
          cf_evaluated_at        INTEGER,
          cf_extra_failure_steps INTEGER,
          cf_extra_wasted_ms     INTEGER,
          cf_note                TEXT,
          user_feedback          TEXT NOT NULL DEFAULT 'none',
          feedback_note          TEXT,
          feedback_at            INTEGER
        );
      `);
      rawDb
        .prepare(
          `INSERT INTO immune_traces (
            trace_id, timestamp, session_id, agent, rule_id, category, mode, evidence_json, cf_status, user_feedback
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          'legacy-1',
          1_700_000_000_000,
          'sess-leg',
          'pi',
          'compaction_floor_high',
          'hygiene',
          'alert',
          JSON.stringify({ citedFactIds: [], summary: 'legacy' }),
          'pending',
          'none',
        );
    } finally {
      rawDb.close();
    }

    const legacyStore = new SqliteImmuneTraceStore({ dbPath: legacyDbPath });
    // Read before migration works cleanly
    const legacyRow = legacyStore.getById('legacy-1');
    expect(legacyRow?.traceId).toBe('legacy-1');
    expect(legacyRow?.counterfactual.outcomeCode).toBeUndefined();

    // Write / update triggers safe ALTER TABLE migration
    expect(
      legacyStore.updateCounterfactual('legacy-1', {
        status: 'confirmed_waste',
        outcomeCode: 'adopted_rolled_over',
        evaluatedAt: 1_700_000_600_000,
      }),
    ).toBe(true);
    legacyStore.record(
      makeTrace({
        traceId: 'legacy-migrated-2',
        category: 'hygiene',
        ruleId: 'memory_drift_compounded',
        evidence: {
          citedFactIds: [],
          summary: 'urgent rollover',
          guidanceTier: 'urgent_rollover',
        },
        counterfactual: {
          status: 'pending',
          outcomeCode: 'pending',
        },
      }),
    );

    const legacyReopened = new SqliteImmuneTraceStore({ dbPath: legacyDbPath });
    expect(legacyReopened.getById('legacy-1')?.counterfactual.outcomeCode).toBe(
      'adopted_rolled_over',
    );
    expect(legacyReopened.getById('legacy-migrated-2')?.evidence.guidanceTier).toBe(
      'urgent_rollover',
    );
    expect(legacyReopened.getById('legacy-migrated-2')?.counterfactual.outcomeCode).toBe('pending');
  });
});
