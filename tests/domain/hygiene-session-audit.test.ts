import { describe, expect, it } from 'vitest';

import {
  buildSessionHygieneAuditSnapshot,
  classifyHygieneTraceTier,
  evaluateHygieneCounterfactual,
  type FactEvent,
  type ImmuneTraceRecord,
} from '../../src/domain/index.js';

function makeHygieneTrace(
  overrides: Partial<ImmuneTraceRecord> & {
    readonly metrics?: Record<string, number | string | boolean>;
  } = {},
): ImmuneTraceRecord {
  const { metrics, ...rest } = overrides;
  return {
    traceId: 'it_hygiene_1',
    timestamp: 1_700_000_000_000,
    sessionId: 'sess-1',
    agent: 'claude',
    projectKey: '/repo/vigil',
    ruleId: 'context_fill_high',
    category: 'hygiene',
    mode: 'alert',
    evidence: {
      citedFactIds: [],
      summary: '上下文水位 97%',
      metrics: {
        compactionCount: 0,
        contextFillRatio: 0.97,
        recentMedianLatencyMs: 6_000,
        ...metrics,
      },
    },
    counterfactual: {
      status: 'pending',
    },
    userFeedback: 'none',
    ...rest,
  };
}

describe('hygiene session audit domain module', () => {
  describe('classifyHygieneTraceTier', () => {
    it('returns urgent_rollover when memory_drift_compounded is present', () => {
      expect(
        classifyHygieneTraceTier(makeHygieneTrace({ ruleId: 'memory_drift_compounded' })),
      ).toBe('urgent_rollover');

      expect(
        classifyHygieneTraceTier(
          makeHygieneTrace({
            ruleId: 'context_fill_high',
            metrics: { reasonCodes: 'context_fill_high,memory_drift_compounded' },
          }),
        ),
      ).toBe('urgent_rollover');
    });

    it('returns compact_recoverable for fresh window (<2 compactions) with context_fill_high or multimodal_bloat and healthy signals', () => {
      expect(
        classifyHygieneTraceTier(
          makeHygieneTrace({
            ruleId: 'context_fill_high',
            metrics: {
              compactionCount: 0,
              contextFillRatio: 0.97,
              recentCacheHitRatio: 0.85,
              latencyDegradationRatio: 1.2,
            },
          }),
        ),
      ).toBe('compact_recoverable');

      expect(
        classifyHygieneTraceTier(
          makeHygieneTrace({
            ruleId: 'multimodal_bloat',
            metrics: {
              compactionCount: 1,
              activeWindowImageCount: 14,
              postCompactionFloorRatio: 0.25,
            },
          }),
        ),
      ).toBe('compact_recoverable');
    });

    it('returns rollover_recommended when compacted >= 2 times or unrecoverable deterioration is detected', () => {
      expect(
        classifyHygieneTraceTier(
          makeHygieneTrace({
            ruleId: 'context_fill_high',
            metrics: { compactionCount: 2, contextFillRatio: 0.97 },
          }),
        ),
      ).toBe('rollover_recommended');

      expect(
        classifyHygieneTraceTier(
          makeHygieneTrace({
            ruleId: 'multimodal_bloat',
            metrics: { compactionCount: 0, recentCacheHitRatio: 0.22 },
          }),
        ),
      ).toBe('rollover_recommended');

      expect(
        classifyHygieneTraceTier(
          makeHygieneTrace({
            ruleId: 'context_fill_high',
            metrics: { compactionCount: 1, postCompactionFloorRatio: 0.48 },
          }),
        ),
      ).toBe('rollover_recommended');

      expect(
        classifyHygieneTraceTier(
          makeHygieneTrace({
            ruleId: 'context_fill_high',
            metrics: { compactionCount: 0, latencyDegradationRatio: 3.2 },
          }),
        ),
      ).toBe('rollover_recommended');
    });
  });

  describe('evaluateHygieneCounterfactual', () => {
    const baseTs = 1_700_000_000_000;
    const baseTrace = makeHygieneTrace({
      timestamp: baseTs,
      metrics: { recentMedianLatencyMs: 6_000 },
    });

    it('detects adopted_compacted when a compaction fact follows the trace', () => {
      const facts: FactEvent[] = [
        {
          id: 'f1',
          ts: baseTs + 5_000,
          sessionId: 'sess-1',
          agentType: 'claude',
          kind: 'compaction',
          tokensBefore: 190_000,
        },
      ];
      const res = evaluateHygieneCounterfactual(baseTrace, facts, baseTs + 10_000);
      expect(res.status).toBe('confirmed_waste');
      expect(res.note).toContain('adopted_compacted');
    });

    it('detects adopted_rolled_over when no work follows for >= 10 minutes', () => {
      const res = evaluateHygieneCounterfactual(baseTrace, [], baseTs + 10 * 60_000);
      expect(res.status).toBe('confirmed_waste');
      expect(res.note).toContain('adopted_rolled_over');
    });

    it('detects ignored_degraded when post-alert latency degrades >= 1.25x and >= 8000ms', () => {
      const facts: FactEvent[] = [
        {
          id: 'n1',
          ts: baseTs + 20_000,
          sessionId: 'sess-1',
          agentType: 'claude',
          kind: 'assistant_note',
          text: 'step 1',
          hasThinking: false,
          responseDurationMs: 11_000,
        },
        {
          id: 'n2',
          ts: baseTs + 40_000,
          sessionId: 'sess-1',
          agentType: 'claude',
          kind: 'assistant_note',
          text: 'step 2',
          hasThinking: false,
          responseDurationMs: 13_000,
        },
      ];
      const res = evaluateHygieneCounterfactual(baseTrace, facts, baseTs + 60_000);
      expect(res.status).toBe('confirmed_waste');
      expect(res.extraWastedMs).toBe(12_000);
      expect(res.note).toContain('ignored_degraded');
    });

    it('detects ignored_degraded when >= 2 subsequent errors occur even without latency spike', () => {
      const facts: FactEvent[] = [
        {
          id: 'n1',
          ts: baseTs + 5_000,
          sessionId: 'sess-1',
          agentType: 'claude',
          kind: 'assistant_note',
          text: 'try 1',
          hasThinking: false,
          responseDurationMs: 3_000,
        },
        {
          id: 'a1',
          ts: baseTs + 6_000,
          sessionId: 'sess-1',
          agentType: 'claude',
          kind: 'action_finished',
          callId: 'c1',
          tool: 'run_command',
          isError: true,
        },
        {
          id: 'n2',
          ts: baseTs + 10_000,
          sessionId: 'sess-1',
          agentType: 'claude',
          kind: 'assistant_note',
          text: 'try 2',
          hasThinking: false,
          responseDurationMs: 3_500,
          errorMessage: 'tool failed again',
        },
      ];
      const res = evaluateHygieneCounterfactual(baseTrace, facts, baseTs + 20_000);
      expect(res.status).toBe('confirmed_waste');
      expect(res.note).toContain('ignored_degraded');
    });

    it('detects ignored_recovered (self_recovered) when subsequent responses stay fast and error-free', () => {
      const facts: FactEvent[] = [
        {
          id: 'u1',
          ts: baseTs + 1_000,
          sessionId: 'sess-1',
          agentType: 'claude',
          kind: 'user_prompt',
          text: 'continue',
        },
        {
          id: 'n1',
          ts: baseTs + 4_000,
          sessionId: 'sess-1',
          agentType: 'claude',
          kind: 'assistant_note',
          text: 'done 1',
          hasThinking: false,
        },
        {
          id: 'u2',
          ts: baseTs + 5_000,
          sessionId: 'sess-1',
          agentType: 'claude',
          kind: 'user_prompt',
          text: 'next',
        },
        {
          id: 'n2',
          ts: baseTs + 8_500,
          sessionId: 'sess-1',
          agentType: 'claude',
          kind: 'assistant_note',
          text: 'done 2',
          hasThinking: false,
        },
      ];
      const res = evaluateHygieneCounterfactual(baseTrace, facts, baseTs + 15_000);
      expect(res.status).toBe('self_recovered');
      expect(res.note).toContain('ignored_recovered');
    });

    it('stays pending when < 10 minutes have elapsed or < 2 post-alert assistant notes exist', () => {
      const tooSoon = evaluateHygieneCounterfactual(baseTrace, [], baseTs + 5 * 60_000);
      expect(tooSoon.status).toBe('pending');

      const singleNote = evaluateHygieneCounterfactual(
        baseTrace,
        [
          {
            id: 'n1',
            ts: baseTs + 2_000,
            sessionId: 'sess-1',
            agentType: 'claude',
            kind: 'assistant_note',
            text: 'only one',
            hasThinking: false,
          },
        ],
        baseTs + 15 * 60_000,
      );
      expect(singleNote.status).toBe('pending');
    });
  });

  describe('buildSessionHygieneAuditSnapshot', () => {
    it('ignores non-hygiene traces, groups by session, and computes adoption & FP rates', () => {
      const baseTs = 1_700_000_000_000;
      const traces: ImmuneTraceRecord[] = [
        // Non-hygiene trace should be excluded
        makeHygieneTrace({
          traceId: 'it_anom',
          sessionId: 'sess-ignored',
          category: 'anomaly',
          ruleId: 'shadow_loop_breaker',
        }),
        // Session 1: 2 alerts -> adopted_compacted
        makeHygieneTrace({
          traceId: 's1_e1',
          sessionId: 'sess-1',
          timestamp: baseTs + 1_000,
          ruleId: 'context_fill_high',
          metrics: { compactionCount: 0, contextFillRatio: 0.95, recentMedianLatencyMs: 5_000 },
          counterfactual: { status: 'pending' },
        }),
        makeHygieneTrace({
          traceId: 's1_e2',
          sessionId: 'sess-1',
          timestamp: baseTs + 5_000,
          ruleId: 'context_fill_high',
          metrics: { compactionCount: 1, contextFillRatio: 0.98, recentMedianLatencyMs: 7_500 },
          counterfactual: {
            status: 'confirmed_waste',
            note: '用户采纳并执行了压缩（adopted_compacted）',
          },
        }),
        // Session 2: ignored_degraded
        makeHygieneTrace({
          traceId: 's2_e1',
          sessionId: 'sess-2',
          timestamp: baseTs + 10_000,
          agent: 'codex',
          ruleId: 'memory_drift_compounded',
          metrics: { compactionCount: 3, contextFillRatio: 0.92, recentMedianLatencyMs: 16_000 },
          counterfactual: {
            status: 'confirmed_waste',
            extraWastedMs: 14_000,
            note: '忽略后继续运行，响应进一步变慢或报错（ignored_degraded）',
          },
        }),
        // Session 3: marked false_positive
        makeHygieneTrace({
          traceId: 's3_e1',
          sessionId: 'sess-3',
          timestamp: baseTs + 20_000,
          ruleId: 'multimodal_bloat',
          metrics: { compactionCount: 0, activeWindowImageCount: 12 },
          userFeedback: 'false_positive',
          counterfactual: { status: 'self_recovered', note: '忽略后继续运行，响应保持平稳（ignored_recovered）' },
        }),
        // Session 4: pending
        makeHygieneTrace({
          traceId: 's4_e1',
          sessionId: 'sess-4',
          timestamp: baseTs + 30_000,
          ruleId: 'cache_thrashing',
          metrics: { compactionCount: 1, recentCacheHitRatio: 0.2 },
          counterfactual: { status: 'pending' },
        }),
      ];

      const snapshot = buildSessionHygieneAuditSnapshot(traces, {
        sinceDays: 14,
        generatedAt: baseTs + 50_000,
      });

      expect(snapshot.totalSessions).toBe(4);
      expect(snapshot.totalAlerts).toBe(5);
      expect(snapshot.adoptedCount).toBe(1);
      expect(snapshot.ignoredDegradedCount).toBe(1);
      expect(snapshot.ignoredRecoveredCount).toBe(0);
      expect(snapshot.falsePositiveCount).toBe(1);
      // 1 adopted / (1 adopted + 1 ignoredDegraded + 0 ignoredRecovered) = 0.5
      expect(snapshot.adoptionRate).toBeCloseTo(0.5, 5);
      // 1 FP event / 5 total alerts = 0.2
      expect(snapshot.falsePositiveRate).toBeCloseTo(0.2, 5);

      // Sorted by lastAlertAt DESC
      expect(snapshot.sessions.map((s) => s.sessionId)).toEqual([
        'sess-4',
        'sess-3',
        'sess-2',
        'sess-1',
      ]);

      const sess1 = snapshot.sessions.find((s) => s.sessionId === 'sess-1');
      expect(sess1?.outcome).toBe('adopted_compacted');
      expect(sess1?.outcomeSummary).toBe('已采纳压缩');
      expect(sess1?.compactSuggestedCount).toBe(2);
      expect(sess1?.peakContextFillRatio).toBe(0.98);
      expect(sess1?.peakLatencyMs).toBe(7_500);

      const sess2 = snapshot.sessions.find((s) => s.sessionId === 'sess-2');
      expect(sess2?.latestTier).toBe('urgent_rollover');
      expect(sess2?.urgentRolloverCount).toBe(1);
      expect(sess2?.outcome).toBe('ignored_degraded');

      const sess3 = snapshot.sessions.find((s) => s.sessionId === 'sess-3');
      expect(sess3?.outcome).toBe('false_positive');
      expect(sess3?.falsePositiveCount).toBe(1);
    });

    it('returns null rates when there are no decided sessions or alerts', () => {
      const snapshot = buildSessionHygieneAuditSnapshot([], {
        sinceDays: 7,
        generatedAt: 1_700_000_000_000,
      });
      expect(snapshot.totalSessions).toBe(0);
      expect(snapshot.totalAlerts).toBe(0);
      expect(snapshot.adoptionRate).toBeNull();
      expect(snapshot.falsePositiveRate).toBeNull();
    });
  });
});
