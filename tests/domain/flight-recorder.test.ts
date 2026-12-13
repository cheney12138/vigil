import { describe, expect, it } from 'vitest';

import {
  assembleFlightTimeline,
  buildFlightAnchorLabel,
  buildPostRollbackHandoffSummary,
  selectRetainedAnchorIds,
} from '../../src/domain/flight-recorder.js';
import type { FlightAnchorEntry } from '../../src/domain/types.js';

const BASE_TS = 1_765_000_000_000;

function makeAnchor(
  overrides: Partial<FlightAnchorEntry> & { readonly checkpointId: string },
): FlightAnchorEntry {
  return {
    waveId: 'wave-1',
    sessionId: 'sess-1',
    anchorKind: 'pre_compact',
    label: '压缩前',
    capturedAt: BASE_TS,
    treeSha: 'abc1234567890',
    status: 'ready',
    canUndoRollback: false,
    ...overrides,
  };
}

describe('buildFlightAnchorLabel', () => {
  it('formats concise Chinese labels for all 4 anchor kinds without internal rule IDs', () => {
    expect(buildFlightAnchorLabel('wave_start')).toBe('波次开始');
    expect(buildFlightAnchorLabel('wave_start', { detail: '实现 Flight Recorder' })).toBe(
      '波次开始 · 实现 Flight Recorder',
    );

    expect(buildFlightAnchorLabel('pre_compact')).toBe('压缩前');
    expect(buildFlightAnchorLabel('pre_compact', { contextFillRatio: 0.82 })).toBe(
      '压缩前 · 上下文 82%',
    );
    expect(buildFlightAnchorLabel('pre_compact', { contextFillRatio: 1.4 })).toBe(
      '压缩前 · 上下文 100%',
    );
    expect(buildFlightAnchorLabel('pre_compact', { contextFillRatio: -0.2 })).toBe(
      '压缩前 · 上下文 0%',
    );

    expect(buildFlightAnchorLabel('pre_subagent_merge')).toBe('子任务合流前');
    expect(
      buildFlightAnchorLabel('pre_subagent_merge', { subagentRole: 'audit-core' }),
    ).toBe('子任务合流前 · audit-core');

    expect(buildFlightAnchorLabel('pre_immune_action')).toBe('安全熔断前');
    expect(
      buildFlightAnchorLabel('pre_immune_action', { ruleLabel: '毁证据熔断' }),
    ).toBe('毁证据熔断前');
    expect(
      buildFlightAnchorLabel('pre_immune_action', { ruleLabel: '毁证据熔断前' }),
    ).toBe('毁证据熔断前');
    expect(
      buildFlightAnchorLabel('pre_immune_action', { ruleLabel: 'shadow_evidence_tamper' }),
    ).toBe('毁证据熔断前');
  });
});

describe('selectRetainedAnchorIds', () => {
  it('retains up to maxRegularCount (default 40) newest regular anchors while always protecting safety snapshots, rollback-protected records, and newest wave_start', () => {
    const records = [
      {
        checkpointId: 'cp-wave-old',
        anchorKind: 'wave_start' as const,
        capturedAt: BASE_TS - 10_000,
      },
      {
        checkpointId: 'cp-wave-newest',
        anchorKind: 'wave_start' as const,
        capturedAt: BASE_TS + 100,
      },
      {
        checkpointId: 'cp-safety',
        capturedAt: BASE_TS - 50_000,
        isSafetySnapshot: true,
      },
      {
        checkpointId: 'cp-protected',
        anchorKind: 'pre_compact' as const,
        capturedAt: BASE_TS - 40_000,
        protectedByRollback: true,
      },
      ...Array.from({ length: 45 }, (_, idx) => ({
        checkpointId: `cp-reg-${idx + 1}`,
        anchorKind: 'pre_compact' as const,
        capturedAt: BASE_TS + 1_000 + idx * 1_000,
      })),
    ];

    const retained = selectRetainedAnchorIds(records);

    expect(retained.has('cp-safety')).toBe(true);
    expect(retained.has('cp-protected')).toBe(true);
    expect(retained.has('cp-wave-newest')).toBe(true);
    // Old wave_start was superseded by newer wave_start and pushed out of 40 regular slots
    expect(retained.has('cp-wave-old')).toBe(false);

    // 40 regular slots = 1 (cp-wave-newest) + 39 newest regular (cp-reg-7 .. cp-reg-45)
    expect(retained.has('cp-reg-45')).toBe(true);
    expect(retained.has('cp-reg-7')).toBe(true);
    expect(retained.has('cp-reg-6')).toBe(false);
    expect(retained.has('cp-reg-1')).toBe(false);
    expect(retained.size).toBe(42); // 2 protected + 40 regular
  });

  it('respects custom maxRegularCount and deterministic tie-breaking on equal timestamps', () => {
    const retained = selectRetainedAnchorIds(
      [
        { checkpointId: 'w1', anchorKind: 'wave_start', capturedAt: BASE_TS },
        { checkpointId: 'a', anchorKind: 'pre_compact', capturedAt: BASE_TS + 100 },
        { checkpointId: 'b', anchorKind: 'pre_compact', capturedAt: BASE_TS + 100 },
        { checkpointId: 'c', anchorKind: 'pre_compact', capturedAt: BASE_TS + 50 },
      ],
      2,
    );

    expect(retained.has('w1')).toBe(true);
    expect(retained.has('a')).toBe(true);
    expect(retained.has('b')).toBe(false);
    expect(retained.has('c')).toBe(false);
    expect(retained.size).toBe(2);
  });
});

describe('assembleFlightTimeline', () => {
  it('filters by waveId/sessionId, sorts newest-first, applies limit while preserving totalAnchors, and picks latestRollbackAnchorId', () => {
    const records: FlightAnchorEntry[] = [
      makeAnchor({
        checkpointId: 'cp-1',
        waveId: 'w1',
        sessionId: 's1',
        anchorKind: 'wave_start',
        label: '波次开始',
        capturedAt: BASE_TS + 1000,
      }),
      makeAnchor({
        checkpointId: 'cp-2',
        waveId: 'w1',
        sessionId: 's1',
        anchorKind: 'pre_compact',
        label: '压缩前 · 上下文 75%',
        capturedAt: BASE_TS + 2000,
        status: 'rolled_back',
        canUndoRollback: true,
      }),
      makeAnchor({
        checkpointId: 'cp-3',
        waveId: 'w1',
        sessionId: 's1',
        anchorKind: 'pre_subagent_merge',
        label: '子任务合流前 · worker-1',
        capturedAt: BASE_TS + 3000,
      }),
      makeAnchor({
        checkpointId: 'cp-other-wave',
        waveId: 'w2',
        sessionId: 's1',
        capturedAt: BASE_TS + 4000,
      }),
      makeAnchor({
        checkpointId: 'cp-other-session',
        waveId: 'w1',
        sessionId: 's2',
        capturedAt: BASE_TS + 5000,
      }),
    ];

    const timeline = assembleFlightTimeline({
      cwd: '/repo',
      repoRoot: '/repo',
      waveId: 'w1',
      sessionId: 's1',
      records,
      limit: 2,
      nowMs: BASE_TS + 9999,
    });

    expect(timeline.generatedAt).toBe(BASE_TS + 9999);
    expect(timeline.totalAnchors).toBe(3);
    expect(timeline.anchors.map((a) => a.checkpointId)).toEqual(['cp-3', 'cp-2']);
    expect(timeline.latestRollbackAnchorId).toBe('cp-2');

    const emptyWave = assembleFlightTimeline({
      cwd: '/repo',
      waveId: 'nonexistent',
      records,
      nowMs: BASE_TS,
    });
    expect(emptyWave.totalAnchors).toBe(0);
    expect(emptyWave.anchors).toEqual([]);
    expect(emptyWave.latestRollbackAnchorId).toBeUndefined();
  });
});

describe('buildPostRollbackHandoffSummary', () => {
  it('generates a clean deterministic Chinese handoff summary with counts, sample files, reason, and baseline notice', () => {
    const anchor = makeAnchor({
      checkpointId: 'cp-2',
      anchorKind: 'pre_subagent_merge',
      label: '子任务合流前 · track-1a',
      capturedAt: BASE_TS + 2000,
    });

    const summary = buildPostRollbackHandoffSummary({
      anchor,
      restoredFiles: ['src/domain/a.ts', 'src/domain/b.ts'],
      removedNewFiles: ['src/domain/tmp.ts'],
      reason: '子任务改动引入编译回归',
    });

    expect(summary).toContain('子任务合流前 · track-1a');
    expect(summary).toContain('回滚原因：子任务改动引入编译回归');
    expect(summary).toContain('已恢复文件 2 个');
    expect(summary).toContain('src/domain/a.ts');
    expect(summary).toContain('已清理新增文件 1 个');
    expect(summary).toContain('src/domain/tmp.ts');
    expect(summary).toContain('干净可验证基线');

    const cleanSummary = buildPostRollbackHandoffSummary({
      anchor,
      restoredFiles: [],
      removedNewFiles: [],
    });
    expect(cleanSummary).toContain('已与该健康锚点一致');
  });
});
