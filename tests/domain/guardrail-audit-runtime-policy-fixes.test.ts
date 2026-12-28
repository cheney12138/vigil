import { describe, expect, it } from 'vitest';

import {
  DEFAULT_CONTEXT_POLICY_CONFIG,
  EpisodeProjector,
  evaluateSessionHygiene,
  extractSessionHygieneTelemetry,
  lookupModelSpec,
  recordAutoCompactAttempt,
  reconcileWaveWithPolicy,
  resolveContextBudget,
} from '../../src/domain/index.js';
import { classifyAction, normalizeErrorFingerprint } from '../../src/domain/action-classifier.js';
import { AnomalyEngine } from '../../src/domain/anomaly-engine.js';
import type { FactEvent, WorkWave } from '../../src/domain/types.js';

const TS = 1_736_300_000_000;
const CWD = '/Users/dev/vigil';

function projectFacts(facts: readonly FactEvent[]) {
  const projector = new EpisodeProjector();
  for (const fact of facts) {
    projector.apply(fact);
  }
  const episodes = [...projector.getEpisodes()];
  const current = projector.getCurrentEpisode();
  if (current !== undefined) {
    episodes.push(current);
  }
  return { episodes };
}

function makeWave(overrides: Partial<WorkWave> = {}): WorkWave {
  return {
    id: 'wave-audit-1',
    mode: 'single_turn',
    title: 'Fix guardrail false positives',
    summary: '改动 1 个文件',
    userPrompt: 'Fix guardrail false positives',
    agentTypes: ['pi'],
    startedAt: TS,
    endedAt: TS + 20_000,
    isRunning: false,
    runningWorkerCount: 0,
    totalWorkerCount: 1,
    health: 'healthy',
    evidenceLevel: 'verified_pass',
    actionCount: 2,
    mutationCount: 1,
    verifyPassCount: 1,
    verifyFailCount: 0,
    touchedFiles: ['src/domain/foo.ts'],
    inspectedFiles: [],
    primarySessionId: 'sess-audit-1',
    dominantPhase: 'verifying',
    microSteps: [],
    workers: [],
    codeChanges: [
      {
        path: 'src/domain/foo.ts',
        addedLines: 4,
        removedLines: 1,
        symbols: ['run'],
        editCount: 1,
      },
    ],
    deliveryReceipt: {
      verdict: 'verified_pass',
      mutatedSourceFiles: 1,
      verificationScope: 'targeted',
      summary: '改 1 文件 · 已通过校验',
    },
    ...overrides,
  };
}

describe('P0 #1 — error_loop TDD false positives & rich fingerprinting', () => {
  it('preserves TS error codes and prefers specific assertion lines over bare FAIL headers', () => {
    const tsA = normalizeErrorFingerprint('src/a.ts:12:5 - error TS2345: Argument of type string is not assignable');
    const tsB = normalizeErrorFingerprint('src/a.ts:12:5 - error TS2322: Type number is not assignable');
    expect(tsA).toContain('ts2345');
    expect(tsB).toContain('ts2322');
    expect(tsA).not.toBe(tsB);

    const vitestA = normalizeErrorFingerprint('FAIL tests/foo.test.ts\n× handles empty input properly');
    const vitestB = normalizeErrorFingerprint('FAIL tests/foo.test.ts\n× rejects invalid token format');
    expect(vitestA).not.toBe(vitestB);
  });

  it('does NOT trigger error_loop on 4 TDD edit-then-retest cycles with changing error details', () => {
    const facts: FactEvent[] = [
      { id: 'u1', parentId: null, ts: TS, kind: 'user_prompt', text: 'TDD fix' },
    ];
    let prev = 'u1';
    let t = TS + 100;
    const errors = [
      'FAIL tests/foo.test.ts\nCommand exited with code 1\nAssertionError: expected foo to equal bar',
      'FAIL tests/foo.test.ts\nCommand exited with code 1\nAssertionError: expected baz to equal qux',
      'FAIL tests/foo.test.ts\nCommand exited with code 1\nAssertionError: expected alpha to equal beta',
      'FAIL tests/foo.test.ts\nCommand exited with code 1\nAssertionError: expected gamma to equal delta',
    ];
    for (let i = 0; i < 4; i += 1) {
      const mStart = `ms-${i}`;
      const mEnd = `me-${i}`;
      facts.push(
        { id: mStart, parentId: prev, ts: t, kind: 'action_started', callId: `mc-${i}`, tool: 'edit', category: 'mutate', targetPath: 'src/foo.ts' },
        { id: mEnd, parentId: mStart, ts: t + 10, kind: 'action_finished', callId: `mc-${i}`, tool: 'edit', isError: false },
      );
      prev = mEnd;
      t += 20;
      const vStart = `vs-${i}`;
      const vEnd = `ve-${i}`;
      facts.push(
        { id: vStart, parentId: prev, ts: t, kind: 'action_started', callId: `vc-${i}`, tool: 'bash', category: 'verify', command: 'npx vitest run tests/foo.test.ts' },
        { id: vEnd, parentId: vStart, ts: t + 50, kind: 'action_finished', callId: `vc-${i}`, tool: 'bash', isError: true, errorSummary: 'Command exited with code 1', outputSummary: errors[i] },
      );
      prev = vEnd;
      t += 100;
    }

    const projection = projectFacts(facts);
    const engine = new AnomalyEngine();
    const res = engine.evaluate({ sessionId: 's-tdd', userPrompt: 'TDD fix', facts, episodes: projection.episodes });
    expect(res.alerts.filter((a) => a.code === 'error_loop')).toEqual([]);
  });

  it('does NOT trigger error_loop even if generic fingerprint collides when mutate changed raw output', () => {
    const facts: FactEvent[] = [
      { id: 'u1', parentId: null, ts: TS, kind: 'user_prompt', text: 'TDD generic' },
    ];
    let prev = 'u1';
    let t = TS + 100;
    const rawOutputs = [
      'step one failed: case alpha mismatch',
      'step two failed: case beta mismatch',
      'step three failed: case gamma mismatch',
      'step four failed: case delta mismatch',
    ];
    for (let i = 0; i < 4; i += 1) {
      facts.push(
        { id: `ms-${i}`, parentId: prev, ts: t, kind: 'action_started', callId: `mc-${i}`, tool: 'edit', category: 'mutate', targetPath: 'src/foo.ts' },
        { id: `me-${i}`, parentId: `ms-${i}`, ts: t + 5, kind: 'action_finished', callId: `mc-${i}`, tool: 'edit', isError: false },
        { id: `vs-${i}`, parentId: `me-${i}`, ts: t + 10, kind: 'action_started', callId: `vc-${i}`, tool: 'bash', category: 'verify', command: 'npx vitest run tests/foo.test.ts' },
        { id: `ve-${i}`, parentId: `vs-${i}`, ts: t + 20, kind: 'action_finished', callId: `vc-${i}`, tool: 'bash', isError: true, errorFingerprint: 'generic-same-fp', errorSummary: rawOutputs[i] },
      );
      prev = `ve-${i}`;
      t += 50;
    }
    const projection = projectFacts(facts);
    const res = new AnomalyEngine().evaluate({ sessionId: 's-gen', userPrompt: 'TDD generic', facts, episodes: projection.episodes });
    expect(res.alerts.filter((a) => a.code === 'error_loop')).toEqual([]);
  });

  it('STILL triggers error_loop when the exact same error repeats 4x despite edits', () => {
    const facts: FactEvent[] = [
      { id: 'u1', parentId: null, ts: TS, kind: 'user_prompt', text: 'stuck loop' },
    ];
    let prev = 'u1';
    let t = TS + 100;
    for (let i = 0; i < 4; i += 1) {
      facts.push(
        { id: `ms-${i}`, parentId: prev, ts: t, kind: 'action_started', callId: `mc-${i}`, tool: 'edit', category: 'mutate', targetPath: 'src/foo.ts' },
        { id: `me-${i}`, parentId: `ms-${i}`, ts: t + 5, kind: 'action_finished', callId: `mc-${i}`, tool: 'edit', isError: false },
        { id: `vs-${i}`, parentId: `me-${i}`, ts: t + 10, kind: 'action_started', callId: `vc-${i}`, tool: 'bash', category: 'verify', command: 'npx vitest run tests/foo.test.ts' },
        { id: `ve-${i}`, parentId: `vs-${i}`, ts: t + 20, kind: 'action_finished', callId: `vc-${i}`, tool: 'bash', isError: true, errorSummary: 'TypeError: x is not a function' },
      );
      prev = `ve-${i}`;
      t += 50;
    }
    const projection = projectFacts(facts);
    const res = new AnomalyEngine().evaluate({ sessionId: 's-stuck', userPrompt: 'stuck loop', facts, episodes: projection.episodes });
    const alert = res.alerts.find((a) => a.code === 'error_loop');
    expect(alert).toBeDefined();
    expect(alert?.metricValue).toBe(4);
  });
});

describe('P0 #2 — healthy high-yield compaction does not trip floor_saturated', () => {
  it('keeps 200K compact preset 195K -> 105K (46% reclaimed) in cooldown, not circuit_broken', () => {
    const status = recordAutoCompactAttempt({
      sessionId: 'sess-healthy-compact',
      outcome: 'succeeded',
      nowMs: TS,
      currentTurnIndex: 5,
      tokensBefore: 195_000,
      tokensAfter: 105_000,
      thresholdTokens: 130_000,
    });
    expect(status.circuitState).toBe('cooldown');
    expect(status.circuitBroken).toBe(false);
    expect(status.circuitReason).toBeUndefined();
  });

  it('still circuit-breaks low-yield floor saturation (135K -> 110K, 18.5% reclaimed)', () => {
    const status = recordAutoCompactAttempt({
      sessionId: 'sess-sat-compact',
      outcome: 'succeeded',
      nowMs: TS,
      currentTurnIndex: 5,
      tokensBefore: 135_000,
      tokensAfter: 110_000,
      thresholdTokens: 130_000,
    });
    expect(status.circuitState).toBe('circuit_broken');
    expect(status.circuitBroken).toBe(true);
    expect(status.circuitReason).toBe('floor_saturated');
  });
});

describe('P1 #4, #8, #11 — session-hygiene accuracy', () => {
  it('#4: exempts severe manual /compact floor failure (75% floor, 79% retention) from post_compaction_grace', () => {
    const report = evaluateSessionHygiene({
      sessionId: 'sess-manual-fail',
      telemetry: {
        compactionCount: 1,
        latestContextTokens: 172_000,
        contextWindowTokens: 200_000,
        contextFillRatio: 0.86,
        postCompactionFloorTokens: 150_000,
        postCompactionFloorRatio: 0.75,
        compactionRetentionRatio: 0.79,
        sessionAgeHours: 1.0,
        turnCount: 11,
        turnCountAtLastCompaction: 10,
        latencySampleCount: 0,
        hasMemoryDriftAlert: false,
      },
    });
    expect(report.decision?.suppressedReason).not.toBe('post_compaction_grace');
    expect(report.decision?.recommendedAction).toBe('new_session');
    expect(report.decision?.primaryReasonCode).toBe('compaction_floor_high');
  });

  it('#8: never triggers trailingPrefixMissStreak for non-caching providers (cacheReadTokens omitted/0)', () => {
    const facts: FactEvent[] = [
      { id: 'm1', parentId: null, ts: TS, kind: 'session_meta', sessionId: 'sess-nocache', cwd: CWD, agentType: 'claude-code' },
      { id: 'n0', parentId: 'm1', ts: TS + 1_000, kind: 'assistant_note', text: 's0', hasThinking: false, model: 'claude-opus-4-6', uncachedInputTokens: 120_000, outputTokens: 200, totalTokens: 120_200 },
      { id: 'n1', parentId: 'n0', ts: TS + 10_000, kind: 'assistant_note', text: 's1', hasThinking: false, model: 'claude-opus-4-6', uncachedInputTokens: 130_000, cacheReadTokens: 0, outputTokens: 200, totalTokens: 130_200 },
      { id: 'n2', parentId: 'n1', ts: TS + 20_000, kind: 'assistant_note', text: 's2', hasThinking: false, model: 'claude-opus-4-6', uncachedInputTokens: 140_000, cacheReadTokens: 0, outputTokens: 200, totalTokens: 140_200 },
      { id: 'n3', parentId: 'n2', ts: TS + 30_000, kind: 'assistant_note', text: 's3', hasThinking: false, model: 'claude-opus-4-6', uncachedInputTokens: 150_000, cacheReadTokens: 0, outputTokens: 200, totalTokens: 150_200 },
    ];
    const telemetry = extractSessionHygieneTelemetry({ facts, turns: [], alerts: [] });
    expect(telemetry.trailingPrefixMissStreak).toBeUndefined();
  });

  it('#8: P1_cache fallback copy does not claim >= 100K when floor is absent', () => {
    const report = evaluateSessionHygiene({
      sessionId: 'sess-cache-copy',
      telemetry: {
        compactionCount: 1,
        latestContextTokens: 150_000,
        contextWindowTokens: 200_000,
        contextFillRatio: 0.75,
        trailingPrefixMissStreak: 3,
        prefixRetentionRatio: 0.1,
        hadPrefixThrashBeforeCompaction: true,
        sessionAgeHours: 1.0,
        turnCount: 10,
        turnCountAtLastCompaction: 5,
        latencySampleCount: 0,
        hasMemoryDriftAlert: false,
      },
    });
    expect(report.decision?.primaryReasonCode).toBe('cache_thrashing');
    expect(report.decision?.copy.explanation).not.toContain('>= 100K');
  });

  it('#11: does not suppress P2/P3 warnings under auto_compact_managed while in backoff', () => {
    const budget = resolveContextBudget({
      agentSource: 'pi',
      executionSurface: 'headless_orchestrated',
      model: 'claude-sonnet-4-6',
      policy: {
        ...DEFAULT_CONTEXT_POLICY_CONFIG,
        agentOverrides: { pi: { preset: 'compact', syncExternalConfig: true } },
      },
    });
    const report = evaluateSessionHygiene({
      sessionId: 'sess-backoff',
      contextBudget: budget,
      autoCompactStatus: {
        sessionId: 'sess-backoff',
        circuitState: 'backoff',
        circuitBroken: false,
        attemptCount: 1,
        consecutiveLowYieldCount: 0,
        consecutiveFailureCount: 1,
        currentTurnIndex: 5,
        backoffUntilTurn: 7,
        updatedAt: TS,
      },
      telemetry: {
        compactionCount: 0,
        latestContextTokens: 175_000,
        contextWindowTokens: 200_000,
        contextFillRatio: 0.875,
        sessionAgeHours: 1.0,
        turnCount: 5,
        latencySampleCount: 0,
        hasMemoryDriftAlert: false,
      },
    });
    expect(report.decision?.suppressedReason).not.toBe('auto_compact_managed');
    expect(report.decision?.recommendedAction).toBe('compact');
  });
});

describe('P1 #5 — policy-reconciler clears stale violations after fix', () => {
  it('clears policyViolations, activeGuardrail, activeAlertBanner, and restores health on clean re-evaluation', () => {
    const violated = reconcileWaveWithPolicy(makeWave({ isRunning: true, endedAt: undefined }), {
      waveId: 'wave-audit-1',
      ruleCount: 1,
      contractGaps: [],
      codeViolations: [
        {
          ruleId: 'no-fs',
          kind: 'code',
          severity: 'red',
          filePath: 'src/domain/foo.ts',
          line: 1,
          reason: 'domain forbids node:fs',
          fixPrompt: 'remove import',
        },
      ],
    });
    expect(violated.health).toBe('alert');
    expect(violated.activeGuardrail?.code).toBe('policy_violation');
    expect(violated.policyViolations).toHaveLength(1);

    const cleared = reconcileWaveWithPolicy(violated, {
      waveId: 'wave-audit-1',
      ruleCount: 1,
      contractGaps: [],
      codeViolations: [],
    });
    expect(cleared.health).toBe('healthy');
    expect(cleared.activeGuardrail).toBeUndefined();
    expect(cleared.activeAlertBanner).toBeUndefined();
    expect(cleared.policyViolations).toBeUndefined();
  });

  it('clears finished wave policyViolationCount and restores health on clean re-evaluation', () => {
    const violated = reconcileWaveWithPolicy(makeWave(), {
      waveId: 'wave-audit-1',
      ruleCount: 1,
      contractGaps: [],
      codeViolations: [
        {
          ruleId: 'no-fs',
          kind: 'code',
          severity: 'red',
          filePath: 'src/domain/foo.ts',
          line: 1,
          reason: 'domain forbids node:fs',
          fixPrompt: 'remove import',
        },
      ],
    });
    expect(violated.deliveryReceipt?.policyViolationCount).toBe(1);
    const cleared = reconcileWaveWithPolicy(violated, {
      waveId: 'wave-audit-1',
      ruleCount: 1,
      contractGaps: [],
      codeViolations: [],
    });
    expect(cleared.health).toBe('healthy');
    expect(cleared.policyViolations).toBeUndefined();
    expect(cleared.deliveryReceipt?.policyViolationCount).toBeUndefined();
  });
});

describe('P1 #9 & #10 — anomaly-engine recovery, scoping, and pre-window calls', () => {
  it('#9: failing verify does not reset unverified_mutation_streak', () => {
    const facts: FactEvent[] = [{ id: 'u1', parentId: null, ts: TS, kind: 'user_prompt', text: 'edits' }];
    let prev = 'u1';
    let t = TS + 10;
    for (let i = 0; i < 3; i += 1) {
      facts.push(
        { id: `m-${i}`, parentId: prev, ts: t, kind: 'action_started', callId: `mc-${i}`, tool: 'edit', category: 'mutate', targetPath: `src/f${i}.ts` },
        { id: `mf-${i}`, parentId: `m-${i}`, ts: t + 2, kind: 'action_finished', callId: `mc-${i}`, tool: 'edit', isError: false },
      );
      prev = `mf-${i}`;
      t += 10;
    }
    facts.push(
      { id: 'v-start', parentId: prev, ts: t, kind: 'action_started', callId: 'vc-fail', tool: 'bash', category: 'verify', command: 'npm test' },
      { id: 'v-end', parentId: 'v-start', ts: t + 5, kind: 'action_finished', callId: 'vc-fail', tool: 'bash', isError: true, errorSummary: 'failed' },
    );
    prev = 'v-end';
    t += 10;
    for (let i = 3; i < 6; i += 1) {
      facts.push(
        { id: `m-${i}`, parentId: prev, ts: t, kind: 'action_started', callId: `mc-${i}`, tool: 'edit', category: 'mutate', targetPath: `src/f${i}.ts` },
        { id: `mf-${i}`, parentId: `m-${i}`, ts: t + 2, kind: 'action_finished', callId: `mc-${i}`, tool: 'edit', isError: false },
      );
      prev = `mf-${i}`;
      t += 10;
    }
    const projection = projectFacts(facts);
    const res = new AnomalyEngine().evaluate({ sessionId: 's-streak', userPrompt: 'edits', facts, episodes: projection.episodes });
    expect(res.alerts.some((a) => a.code === 'unverified_mutation_streak')).toBe(true);
  });

  it('#9: unrelated verify family (eslint) does not clear vitest error_loop', () => {
    const facts: FactEvent[] = [{ id: 'u1', parentId: null, ts: TS, kind: 'user_prompt', text: 'fix test' }];
    let prev = 'u1';
    let t = TS + 10;
    for (let i = 0; i < 4; i += 1) {
      facts.push(
        { id: `vs-${i}`, parentId: prev, ts: t, kind: 'action_started', callId: `vc-${i}`, tool: 'bash', category: 'verify', command: 'npx vitest run a.test.ts' },
        { id: `ve-${i}`, parentId: `vs-${i}`, ts: t + 5, kind: 'action_finished', callId: `vc-${i}`, tool: 'bash', isError: true, errorSummary: 'AssertionError: broken invariant' },
      );
      prev = `ve-${i}`;
      t += 10;
      if (i === 1) {
        facts.push(
          { id: 'lint-s', parentId: prev, ts: t, kind: 'action_started', callId: 'lint-c', tool: 'bash', category: 'verify', command: 'npx eslint src/' },
          { id: 'lint-e', parentId: 'lint-s', ts: t + 5, kind: 'action_finished', callId: 'lint-c', tool: 'bash', isError: false },
        );
        prev = 'lint-e';
        t += 10;
      }
    }
    const projection = projectFacts(facts);
    const res = new AnomalyEngine().evaluate({ sessionId: 's-fam', userPrompt: 'fix test', facts, episodes: projection.episodes });
    expect(res.alerts.some((a) => a.code === 'error_loop' && !a.resolved)).toBe(true);
  });

  it('#10: duplicate_read resets on mutate of same path and resolves on compaction', () => {
    const facts: FactEvent[] = [
      { id: 'u1', parentId: null, ts: TS, kind: 'user_prompt', text: 'read-edit loop' },
      { id: 'r1', parentId: 'u1', ts: TS + 10, kind: 'action_started', callId: 'rc1', tool: 'read_file', category: 'inspect', targetPath: 'src/a.ts', readRange: '1-50' },
      { id: 'rf1', parentId: 'r1', ts: TS + 11, kind: 'action_finished', callId: 'rc1', tool: 'read_file', isError: false },
      { id: 'r2', parentId: 'rf1', ts: TS + 20, kind: 'action_started', callId: 'rc2', tool: 'read_file', category: 'inspect', targetPath: 'src/a.ts', readRange: '1-50' },
      { id: 'rf2', parentId: 'r2', ts: TS + 21, kind: 'action_finished', callId: 'rc2', tool: 'read_file', isError: false },
      { id: 'm1', parentId: 'rf2', ts: TS + 30, kind: 'action_started', callId: 'mc1', tool: 'edit', category: 'mutate', targetPath: 'src/a.ts' },
      { id: 'mf1', parentId: 'm1', ts: TS + 31, kind: 'action_finished', callId: 'mc1', tool: 'edit', isError: false },
      { id: 'r3', parentId: 'mf1', ts: TS + 40, kind: 'action_started', callId: 'rc3', tool: 'read_file', category: 'inspect', targetPath: 'src/a.ts', readRange: '1-50' },
      { id: 'rf3', parentId: 'r3', ts: TS + 41, kind: 'action_finished', callId: 'rc3', tool: 'read_file', isError: false },
    ];
    const projection = projectFacts(facts);
    const res = new AnomalyEngine().evaluate({ sessionId: 's-dup', userPrompt: 'read-edit loop', facts, episodes: projection.episodes });
    expect(res.alerts.filter((a) => a.code === 'duplicate_read')).toEqual([]);
  });

  it('#10: scope_drift resolves on user_prompt', () => {
    const facts: FactEvent[] = [
      { id: 'u1', parentId: null, ts: TS, kind: 'user_prompt', text: 'edit dirs' },
      { id: 'm1', parentId: 'u1', ts: TS + 10, kind: 'action_started', callId: 'mc1', tool: 'edit', category: 'mutate', targetPath: 'packages/a/x.ts' },
      { id: 'm2', parentId: 'm1', ts: TS + 20, kind: 'action_started', callId: 'mc2', tool: 'edit', category: 'mutate', targetPath: 'packages/b/y.ts' },
      { id: 'm3', parentId: 'm2', ts: TS + 30, kind: 'action_started', callId: 'mc3', tool: 'edit', category: 'mutate', targetPath: 'packages/c/z.ts' },
      { id: 'u2', parentId: 'm3', ts: TS + 40, kind: 'user_prompt', text: 'thanks, next task' },
    ];
    const projection = projectFacts(facts);
    const res = new AnomalyEngine().evaluate({ sessionId: 's-drift', userPrompt: 'thanks', facts, episodes: projection.episodes });
    const drift = res.alerts.find((a) => a.code === 'scope_drift');
    expect(drift?.resolved).toBe(true);
  });

  it('#9: cross-stack verify (npm run typecheck) does not reset swift file_churn', () => {
    const facts: FactEvent[] = [{ id: 'u1', parentId: null, ts: TS, kind: 'user_prompt', text: 'churn swift' }];
    let prev = 'u1';
    let t = TS + 10;
    for (let i = 0; i < 6; i += 1) {
      facts.push(
        { id: `ms-${i}`, parentId: prev, ts: t, kind: 'action_started', callId: `mc-${i}`, tool: 'edit', category: 'mutate', targetPath: 'Sources/App.swift' },
        { id: `me-${i}`, parentId: `ms-${i}`, ts: t + 2, kind: 'action_finished', callId: `mc-${i}`, tool: 'edit', isError: false },
      );
      prev = `me-${i}`;
      t += 10;
      if (i === 2) {
        facts.push(
          { id: 'ts-s', parentId: prev, ts: t, kind: 'action_started', callId: 'ts-c', tool: 'bash', category: 'verify', command: 'npm run typecheck' },
          { id: 'ts-e', parentId: 'ts-s', ts: t + 5, kind: 'action_finished', callId: 'ts-c', tool: 'bash', isError: false },
        );
        prev = 'ts-e';
        t += 10;
      }
    }
    const res = new AnomalyEngine().evaluate({
      sessionId: 's-churn',
      userPrompt: 'churn swift',
      facts,
      episodes: [
        {
          id: 'ep-churn-1',
          turnIndex: 0,
          phase: 'mutating',
          startedAt: TS,
          factIds: facts.map((f) => f.id),
          touchedFiles: ['Sources/App.swift'],
          verifyPassCount: 1,
          verifyFailCount: 0,
          actionCount: 7,
          mutationCount: 6,
          probeCount: 0,
          toolsUsed: { edit: 6, bash: 1 },
          inspectedFiles: [],
          title: 'churn swift',
        },
      ],
    });
    const churn = res.alerts.find((a) => a.code === 'file_churn');
    expect(churn).toBeDefined();
    expect(churn?.metricValue).toBe(6);
  });

  it('P2 #15: pre-window action_started (startedOrder: -1) still counts toward error_loop', () => {
    const facts: FactEvent[] = [
      { id: 'u1', parentId: null, ts: TS, kind: 'user_prompt', text: 'pre-window loop' },
      { id: 's1', parentId: 'u1', ts: TS + 10, kind: 'action_started', callId: 'c1', tool: 'bash', category: 'verify', command: 'npm test' },
      { id: 's2', parentId: 's1', ts: TS + 20, kind: 'action_started', callId: 'c2', tool: 'bash', category: 'verify', command: 'npm test' },
      { id: 's3', parentId: 's2', ts: TS + 30, kind: 'action_started', callId: 'c3', tool: 'bash', category: 'verify', command: 'npm test' },
      { id: 's4', parentId: 's3', ts: TS + 40, kind: 'action_started', callId: 'c4', tool: 'bash', category: 'verify', command: 'npm test' },
      { id: 'e1', parentId: 's4', ts: TS + 50, kind: 'action_finished', callId: 'c1', tool: 'bash', isError: true, errorSummary: 'TypeError: boom' },
      { id: 'e2', parentId: 'e1', ts: TS + 60, kind: 'action_finished', callId: 'c2', tool: 'bash', isError: true, errorSummary: 'TypeError: boom' },
      { id: 'e3', parentId: 'e2', ts: TS + 70, kind: 'action_finished', callId: 'c3', tool: 'bash', isError: true, errorSummary: 'TypeError: boom' },
      { id: 'e4', parentId: 'e3', ts: TS + 80, kind: 'action_finished', callId: 'c4', tool: 'bash', isError: true, errorSummary: 'TypeError: boom' },
    ];
    const projection = projectFacts(facts);
    const res = new AnomalyEngine().evaluate({
      sessionId: 's-prewin',
      userPrompt: 'pre-window loop',
      facts,
      episodes: projection.episodes,
      recentWindowSize: 4,
    });
    const alert = res.alerts.find((a) => a.code === 'error_loop');
    expect(alert).toBeDefined();
    expect(alert?.metricValue).toBe(4);
  });
});

describe('P2 #12 — model-spec & 1M heuristic accuracy', () => {
  it('does not promote claude-3-5-sonnet or claude-3-7-sonnet to 1M context window', () => {
    const budget35 = resolveContextBudget({
      agentSource: 'claude-code',
      executionSurface: 'interactive',
      model: 'claude-3-5-sonnet-20241022',
      observedContextTokens: 210_000,
    });
    expect(budget35.configuredCeiling).toBe(200_000);

    const budget37 = resolveContextBudget({
      agentSource: 'claude-code',
      executionSurface: 'interactive',
      model: 'claude-3-7-sonnet',
      observedContextTokens: 210_000,
    });
    expect(budget37.configuredCeiling).toBe(200_000);
  });

  it('matches o3-mini before o3 and avoids false codename substring hits', () => {
    const o3Mini = lookupModelSpec('o3-mini');
    expect(o3Mini?.contextWindow).toBe(200_000);
    expect(o3Mini?.inputPerM).toBe(1.1);

    expect(lookupModelSpec('my-carbonated-model')).toBeUndefined();
    expect(lookupModelSpec('dehydrogenase-v2')).toBeUndefined();
    expect(classifyAction('bash', { command: 'echo hi' })).toBeDefined();
  });
});
