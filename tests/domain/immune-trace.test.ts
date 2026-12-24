import { describe, expect, it } from 'vitest';

import {
  buildDeterministicTraceId,
  buildImmuneAuditSummarySnapshot,
  buildSanitizedGoldenSnippet,
  DEFAULT_IMMUNE_GRADUATION_THRESHOLDS,
  redactSensitiveText,
  summarizeImmuneTracesByRule,
} from '../../src/domain/immune-trace.js';
import type { FactEvent, ImmuneTraceRecord } from '../../src/domain/types.js';

const BASE_TS = 1_765_000_000_000;

function makeTrace(overrides: Partial<ImmuneTraceRecord> = {}): ImmuneTraceRecord {
  return {
    traceId: 'it_0000000000000001',
    timestamp: BASE_TS,
    sessionId: 'sess-1',
    agent: 'codex',
    ruleId: 'shadow_loop_breaker',
    category: 'immune_shadow',
    mode: 'shadow',
    evidence: {
      citedFactIds: ['f1'],
      summary: '相同命令连续失败 3 次',
    },
    counterfactual: {
      status: 'pending',
    },
    userFeedback: 'none',
    ...overrides,
  };
}

describe('buildDeterministicTraceId', () => {
  it('generates deterministic it_<16hex> IDs without collisions across part boundaries', () => {
    const id1 = buildDeterministicTraceId(['sess-1', 'shadow_loop_breaker', 'npm test']);
    const id2 = buildDeterministicTraceId(['sess-1', 'shadow_loop_breaker', 'npm test']);
    const idBoundaryA = buildDeterministicTraceId(['ab', 'c']);
    const idBoundaryB = buildDeterministicTraceId(['a', 'bc']);
    const idUnicode = buildDeterministicTraceId(['会话', '规则']);

    expect(id1).toMatch(/^it_[0-9a-f]{16}$/u);
    expect(id1).toBe(id2);
    expect(idBoundaryA).not.toBe(idBoundaryB);
    expect(idUnicode).toMatch(/^it_[0-9a-f]{16}$/u);
  });
});

describe('summarizeImmuneTracesByRule & graduation thresholds', () => {
  it('exports default graduation thresholds matching Track 1A', () => {
    expect(DEFAULT_IMMUNE_GRADUATION_THRESHOLDS).toEqual({
      minTotalHits: 10,
      minDecidedCount: 10,
      minPrecisionRate: 0.9,
      maxFalsePositiveRate: 0.02,
    });
  });

  it('aggregates by (ruleId, category), applies precision/FP semantics, and sorts by totalHits DESC then ruleId ASC', () => {
    const traces: ImmuneTraceRecord[] = [
      // ruleA: 2 hits
      makeTrace({
        traceId: 'it_a1',
        ruleId: 'rule_b',
        counterfactual: { status: 'confirmed_waste', extraWastedMs: 4000 },
      }),
      makeTrace({
        traceId: 'it_a2',
        ruleId: 'rule_b',
        counterfactual: { status: 'self_recovered' },
      }),
      // rule_a: 2 hits (tie on totalHits -> rule_a before rule_b)
      makeTrace({
        traceId: 'it_b1',
        ruleId: 'rule_a',
        counterfactual: { status: 'confirmed_waste', extraWastedMs: 2500 },
        userFeedback: 'false_positive', // overrides confirmed_waste -> neg, excluded from savedMs
      }),
      makeTrace({
        traceId: 'it_b2',
        ruleId: 'rule_a',
        counterfactual: { status: 'inconclusive', extraWastedMs: 9999 },
        userFeedback: 'helpful', // overrides inconclusive -> pos, but status !== confirmed_waste so no savedMs
      }),
      // rule_c: 3 hits, all inconclusive/pending -> precisionRate null
      makeTrace({
        traceId: 'it_c1',
        ruleId: 'rule_c',
        counterfactual: { status: 'pending' },
      }),
      makeTrace({
        traceId: 'it_c2',
        ruleId: 'rule_c',
        counterfactual: { status: 'inconclusive' },
      }),
      makeTrace({
        traceId: 'it_c3',
        ruleId: 'rule_c',
        timestamp: BASE_TS - 10_000, // excluded when sinceMs === BASE_TS
        counterfactual: { status: 'confirmed_waste', extraWastedMs: 1000 },
      }),
      // hygiene ignored_degraded: extraWastedMs is wasted time, NEVER savedMs
      makeTrace({
        traceId: 'it_h1',
        ruleId: 'context_fill_high',
        category: 'hygiene',
        counterfactual: {
          status: 'confirmed_waste',
          outcomeCode: 'ignored_degraded',
          extraWastedMs: 12_000,
          note: '忽略后继续运行，响应进一步变慢或报错（ignored_degraded）',
        },
      }),
      makeTrace({
        traceId: 'it_h2',
        ruleId: 'shadow_ignored_legacy',
        category: 'immune_shadow',
        counterfactual: {
          status: 'confirmed_waste',
          outcomeCode: 'ignored_degraded',
          extraWastedMs: 7_500,
        },
      }),
    ];

    const allStats = summarizeImmuneTracesByRule(traces);
    expect(allStats.map((r) => `${r.ruleId}:${r.totalHits}`)).toEqual([
      'rule_c:3',
      'rule_a:2',
      'rule_b:2',
      'context_fill_high:1',
      'shadow_ignored_legacy:1',
    ]);

    const ruleA = allStats.find((r) => r.ruleId === 'rule_a')!;
    expect(ruleA.precisionRate).toBe(0.5);
    expect(ruleA.falsePositiveRate).toBe(0.5);
    expect(ruleA.totalEstimatedSavedMs).toBe(0);
    expect(ruleA.helpfulFeedback).toBe(1);
    expect(ruleA.falsePositiveFeedback).toBe(1);

    const ruleB = allStats.find((r) => r.ruleId === 'rule_b')!;
    expect(ruleB.precisionRate).toBe(0.5);
    expect(ruleB.falsePositiveRate).toBe(0);
    expect(ruleB.totalEstimatedSavedMs).toBe(4000);

    const hygIgnored = allStats.find((r) => r.ruleId === 'context_fill_high')!;
    expect(hygIgnored.totalEstimatedSavedMs).toBe(0);

    const shadowIgnored = allStats.find((r) => r.ruleId === 'shadow_ignored_legacy')!;
    expect(shadowIgnored.totalEstimatedSavedMs).toBe(0);

    const sinceStats = summarizeImmuneTracesByRule(traces, { sinceMs: BASE_TS });
    const ruleCSince = sinceStats.find((r) => r.ruleId === 'rule_c')!;
    expect(ruleCSince.totalHits).toBe(2);
    expect(ruleCSince.precisionRate).toBeNull();
    expect(ruleCSince.falsePositiveRate).toBe(0);
  });

  it('evaluates readyForGraduation boundary conditions accurately', () => {
    const makeBatch = (
      confirmed: number,
      selfRecovered: number,
      falsePositive: number,
      pending = 0,
    ): ImmuneTraceRecord[] => {
      const items: ImmuneTraceRecord[] = [];
      let idx = 0;
      for (let i = 0; i < confirmed; i += 1) {
        idx += 1;
        items.push(
          makeTrace({
            traceId: `it_${idx}`,
            counterfactual: { status: 'confirmed_waste', extraWastedMs: 1000 },
          }),
        );
      }
      for (let i = 0; i < selfRecovered; i += 1) {
        idx += 1;
        items.push(
          makeTrace({
            traceId: `it_${idx}`,
            counterfactual: { status: 'self_recovered' },
          }),
        );
      }
      for (let i = 0; i < falsePositive; i += 1) {
        idx += 1;
        items.push(
          makeTrace({
            traceId: `it_${idx}`,
            counterfactual: { status: 'confirmed_waste', extraWastedMs: 1000 },
            userFeedback: 'false_positive',
          }),
        );
      }
      for (let i = 0; i < pending; i += 1) {
        idx += 1;
        items.push(
          makeTrace({
            traceId: `it_${idx}`,
            counterfactual: { status: 'pending' },
          }),
        );
      }
      return items;
    };

    // Exact boundary: 10 hits, 10 decided, 9/10 = 0.90, 0 FP -> ready
    const exactPass = summarizeImmuneTracesByRule(makeBatch(9, 1, 0))[0]!;
    expect(exactPass.precisionRate).toBe(0.9);
    expect(exactPass.falsePositiveRate).toBe(0);
    expect(exactPass.readyForGraduation).toBe(true);

    // 9 hits -> not ready
    const tooFewHits = summarizeImmuneTracesByRule(makeBatch(9, 0, 0))[0]!;
    expect(tooFewHits.readyForGraduation).toBe(false);

    // 10 hits, 9 decided + 1 pending -> not ready
    const tooFewDecided = summarizeImmuneTracesByRule(makeBatch(9, 0, 0, 1))[0]!;
    expect(tooFewDecided.readyForGraduation).toBe(false);

    // 8/10 = 0.80 -> not ready
    const lowPrecision = summarizeImmuneTracesByRule(makeBatch(8, 2, 0))[0]!;
    expect(lowPrecision.precisionRate).toBe(0.8);
    expect(lowPrecision.readyForGraduation).toBe(false);

    // 1 FP in 10 hits -> 0.10 > 0.02 -> not ready
    const highFp = summarizeImmuneTracesByRule(makeBatch(9, 0, 1))[0]!;
    expect(highFp.falsePositiveRate).toBe(0.1);
    expect(highFp.readyForGraduation).toBe(false);

    // 1 FP in 50 hits -> 0.02 <= 0.02 and 49/50 = 0.98 -> ready
    const boundaryFpPass = summarizeImmuneTracesByRule(makeBatch(49, 0, 1))[0]!;
    expect(boundaryFpPass.precisionRate).toBe(0.98);
    expect(boundaryFpPass.falsePositiveRate).toBe(0.02);
    expect(boundaryFpPass.readyForGraduation).toBe(true);
  });

  it('builds audit summary snapshot filtered by sinceMs', () => {
    const traces = [
      makeTrace({ traceId: 'it_1', timestamp: BASE_TS - 1000 }),
      makeTrace({ traceId: 'it_2', timestamp: BASE_TS }),
      makeTrace({ traceId: 'it_3', timestamp: BASE_TS + 1000 }),
    ];

    const snapshot = buildImmuneAuditSummarySnapshot(traces, {
      nowMs: BASE_TS + 5000,
      sinceMs: BASE_TS,
    });

    expect(snapshot.generatedAt).toBe(BASE_TS + 5000);
    expect(snapshot.sinceMs).toBe(BASE_TS);
    expect(snapshot.totalTraces).toBe(2);
    expect(snapshot.rules).toHaveLength(1);
    expect(snapshot.rules[0]!.totalHits).toBe(2);
  });

  it('populates executionMode from activeModes (defaulting graduatable rules to shadow) and graduationGapReason', () => {
    const makeBatch = (
      ruleId: string,
      confirmed: number,
      selfRecovered: number,
      falsePositive: number,
      pending = 0,
    ): ImmuneTraceRecord[] => {
      const items: ImmuneTraceRecord[] = [];
      let idx = 0;
      for (let i = 0; i < confirmed; i += 1) {
        idx += 1;
        items.push(
          makeTrace({
            traceId: `it_${ruleId}_${idx}`,
            ruleId,
            counterfactual: { status: 'confirmed_waste', extraWastedMs: 1000 },
          }),
        );
      }
      for (let i = 0; i < selfRecovered; i += 1) {
        idx += 1;
        items.push(
          makeTrace({
            traceId: `it_${ruleId}_${idx}`,
            ruleId,
            counterfactual: { status: 'self_recovered' },
          }),
        );
      }
      for (let i = 0; i < falsePositive; i += 1) {
        idx += 1;
        items.push(
          makeTrace({
            traceId: `it_${ruleId}_${idx}`,
            ruleId,
            counterfactual: { status: 'confirmed_waste', extraWastedMs: 1000 },
            userFeedback: 'false_positive',
          }),
        );
      }
      for (let i = 0; i < pending; i += 1) {
        idx += 1;
        items.push(
          makeTrace({
            traceId: `it_${ruleId}_${idx}`,
            ruleId,
            counterfactual: { status: 'pending' },
          }),
        );
      }
      return items;
    };

    const traces: ImmuneTraceRecord[] = [
      ...makeBatch('shadow_loop_breaker', 10, 0, 0),
      ...makeBatch('shadow_unverified_stop', 4, 0, 0),
      ...makeBatch('shadow_evidence_tamper', 9, 0, 1),
      ...makeBatch('shadow_subagent_unverified_claim', 8, 2, 0),
    ];

    const defaultStats = summarizeImmuneTracesByRule(traces);
    const loopDefault = defaultStats.find((r) => r.ruleId === 'shadow_loop_breaker')!;
    const stopDefault = defaultStats.find((r) => r.ruleId === 'shadow_unverified_stop')!;
    const tamperDefault = defaultStats.find((r) => r.ruleId === 'shadow_evidence_tamper')!;
    const subagentDefault = defaultStats.find(
      (r) => r.ruleId === 'shadow_subagent_unverified_claim',
    )!;

    expect(loopDefault.executionMode).toBe('shadow');
    expect(loopDefault.graduationGapReason).toBe('已达转正标准');

    expect(stopDefault.executionMode).toBe('shadow');
    expect(stopDefault.graduationGapReason).toBe('样本观察中（当前 4/10 次）');

    expect(tamperDefault.executionMode).toBe('shadow');
    expect(tamperDefault.graduationGapReason).toBe('误报率偏高（10.0%）');

    expect(subagentDefault.executionMode).toBeUndefined();
    expect(subagentDefault.graduationGapReason).toBe('精准度未达标（80%）');

    const activeModes = {
      shadow_loop_breaker: 'soft_block' as const,
      shadow_unverified_stop: 'shadow' as const,
      shadow_evidence_tamper: 'soft_block' as const,
    };
    const snapshot = buildImmuneAuditSummarySnapshot(traces, {
      nowMs: BASE_TS + 5000,
      activeModes,
    });
    expect(snapshot.activeModes).toEqual(activeModes);
    expect(
      snapshot.rules.find((r) => r.ruleId === 'shadow_loop_breaker')?.executionMode,
    ).toBe('soft_block');
    expect(
      snapshot.rules.find((r) => r.ruleId === 'shadow_evidence_tamper')?.executionMode,
    ).toBe('soft_block');
  });
});

describe('redactSensitiveText & buildSanitizedGoldenSnippet', () => {
  it('redacts macOS/Linux/Windows home paths, emails, Bearer tokens, API keys, and long hex secrets', () => {
    const raw = [
      'mac=/Users/alice/work/secret-repo/src/index.ts',
      'linux=/home/bob/projects/app/main.py',
      'win=C:\\Users\\charlie\\code\\app.ts',
      'email=alice.dev@example.com',
      'auth=Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.abc.def',
      'openai=sk-proj-abcdefghijklmnopqrstuvwxyz123456',
      'github=ghp_1234567890abcdefghijklmnopqrstuvwxyz',
      'slack=xoxb-1234567890-abcdef123456',
      'hex=0123456789abcdef0123456789abcdef01234567',
    ].join('\n');

    const redacted = redactSensitiveText(raw);

    expect(redacted).not.toContain('alice');
    expect(redacted).not.toContain('bob');
    expect(redacted).not.toContain('charlie');
    expect(redacted).not.toContain('example.com');
    expect(redacted).not.toContain('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9');
    expect(redacted).not.toContain('sk-proj-');
    expect(redacted).not.toContain('ghp_123456');
    expect(redacted).not.toContain('xoxb-123456');
    expect(redacted).not.toContain('0123456789abcdef0123456789abcdef');

    expect(redacted).toContain('/workspace/work/secret-repo/src/index.ts');
    expect(redacted).toContain('/workspace/projects/app/main.py');
    expect(redacted).toContain('/workspace/code/app.ts');
    expect(redacted).toContain('<REDACTED_EMAIL>');
    expect(redacted).toContain('Bearer <REDACTED_TOKEN>');
    expect(redacted).toContain('<REDACTED_KEY>');
    expect(redacted).toContain('<REDACTED_TOKEN>');
    expect(redacted).toContain('<REDACTED_HEX>');
  });

  it('builds a sanitized GoldenCase TypeScript snippet centered around trace.timestamp capped at maxFacts', () => {
    const facts: FactEvent[] = Array.from({ length: 30 }, (_, idx) => ({
      id: `f-${idx + 1}`,
      parentId: idx === 0 ? null : `f-${idx}`,
      ts: BASE_TS + idx * 1000,
      kind: 'action_started',
      callId: `call-${idx + 1}`,
      tool: 'bash',
      category: 'verify',
      command: `cd /Users/qianyuchen/work/private && npm test --token sk-ant-secret123456789012`,
      targetPath: `/Users/qianyuchen/work/private/file-${idx + 1}.ts`,
    }));

    const trace = makeTrace({
      traceId: 'it_abcdef0123456789',
      timestamp: BASE_TS + 15_000,
      ruleId: 'shadow_loop_breaker',
      category: 'immune_shadow',
      mode: 'shadow',
      evidence: {
        citedFactIds: ['f-16'],
        summary: 'Fail at /Users/qianyuchen/work/private with bob@corp.com',
      },
    });

    const snippet = buildSanitizedGoldenSnippet(trace, facts, {
      caseId: 'custom-loop-case',
      maxFacts: 6,
    });

    expect(snippet).toContain('// traceId: it_abcdef0123456789');
    expect(snippet).toContain('// ruleId: shadow_loop_breaker');
    expect(snippet).toContain('// category: immune_shadow');
    expect(snippet).toContain('// mode: shadow');
    expect(snippet).toContain("id: 'custom-loop-case'");
    expect(snippet).not.toContain('qianyuchen');
    expect(snippet).not.toContain('sk-ant-secret');
    expect(snippet).not.toContain('bob@corp.com');
    expect(snippet).toContain('/workspace/work/private');
    expect(snippet).toContain('"id": "f-16"');
    // Capped at 6 facts centered near f-16 (f-13..f-18)
    expect(snippet).not.toContain('"id": "f-1"');
    expect(snippet).not.toContain('"id": "f-30"');
  });
});
