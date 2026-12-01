import { describe, expect, it } from 'vitest';

import type { L2DiagnosisRequest, SemanticAnnotation } from '../src/domain/types.js';
import type { SemanticDiagnoserPort } from '../src/ports/index.js';
import { SessionEngine } from '../src/domain/index.js';
import {
  formatGoldenEvalReport,
  runGoldenEval,
  type GoldenEvalSummary,
} from '../src/app/golden-eval.js';
import {
  GOLDEN_CASES,
  goldenCaseById,
} from './fixtures/golden-sessions.js';

// ============================================================================
// Diagnoser doubles (port-level only: no adapters, no network, no filesystem)
// ============================================================================

/** Well-behaved L2: cites real fact ids and ships a complete stage story. */
class GroundedDiagnoser implements SemanticDiagnoserPort {
  readonly name = 'test-grounded-llm';
  readonly calls: L2DiagnosisRequest[] = [];

  async diagnose(request: L2DiagnosisRequest): Promise<SemanticAnnotation> {
    this.calls.push(request);
    const cited = request.episode.factIds.slice(-3);
    // Verdict must be backed by *this* episode's evidence, otherwise the kernel
    // guardrail correctly rejects a `grounded_progress` claim as hallucination.
    const hasEvidence = request.episode.verifyPassCount > 0 || request.episode.probeCount > 0;
    const verdict =
      request.alerts.length > 0
        ? 'speculative_guessing'
        : hasEvidence
          ? 'grounded_progress'
          : 'uncertain';
    return {
      id: `grounded:${request.episode.id}`,
      targetEpisodeId: request.episode.id,
      verdict,
      confidence: 'high',
      citedFactIds: cited,
      verificationStatus: 'pending',
      stageTitle: `阶段 ${request.episode.id} · ${request.episode.phase}`,
      whatChanged: `本轮改了 ${request.episode.mutationCount} 处，验证通过 ${request.episode.verifyPassCount} 次。`,
      decisionNote: '只改最小必要面，先验证再扩散。',
      oneLineSummary: `第 ${request.episode.turnIndex + 1} 轮 ${request.episode.phase} 阶段闭环。`,
      steeringPrompt: '保持小步验证。',
      createdAt: Date.now(),
    };
  }
}

/** Adversarial L2: invents evidence that does not exist in the ledger. */
class HallucinatingDiagnoser implements SemanticDiagnoserPort {
  readonly name = 'test-hallucinating-llm';

  async diagnose(request: L2DiagnosisRequest): Promise<SemanticAnnotation> {
    return {
      id: `ghost:${request.episode.id}`,
      targetEpisodeId: request.episode.id,
      verdict: 'grounded_progress',
      confidence: 'high',
      citedFactIds: ['ghost-fact-1', 'ghost-fact-2'],
      verificationStatus: 'pending',
      stageTitle: '编造出来的阶段标题',
      whatChanged: '编造出来的改动说明',
      oneLineSummary: '编造出来的一句话说结论。',
      createdAt: Date.now(),
    };
  }
}

function createEngine() {
  return new SessionEngine();
}

// ============================================================================
// Golden corpus shape
// ============================================================================

describe('golden fixtures', () => {
  it('提供 4 个脱敏黄金会话，覆盖三档健康度与四个核心异常场景', () => {
    expect(GOLDEN_CASES).toHaveLength(4);

    const healthy = goldenCaseById('healthy_grounded_feature');
    expect(healthy.expectedHealth).toBe('healthy');
    expect(healthy.expectedAlertCodes).toEqual([]);

    const speculative = goldenCaseById('speculative_unverified_edit');
    expect(speculative.expectedHealth).toBe('watch');
    expect(speculative.expectedAlertCodes).toContain('unverified_mutation_streak');

    const loop = goldenCaseById('compile_error_loop');
    expect(loop.expectedHealth).toBe('alert');
    expect(loop.expectedAlertCodes).toContain('error_loop');

    const drift = goldenCaseById('scope_drift_expansion');
    expect(drift.expectedHealth).toBe('watch');
    expect(drift.expectedAlertCodes).toContain('scope_drift');

    for (const goldenCase of GOLDEN_CASES) {
      expect(goldenCase.events.length).toBeGreaterThan(4);
      expect(goldenCase.events[0]?.kind).toBe('session_meta');
      expect(goldenCase.description.length).toBeGreaterThan(0);
    }
  });
});

// ============================================================================
// Benchmark run
// ============================================================================

describe('runGoldenEval', () => {
  it('默认语料 + 合规 L2：4/4 通过，L1 判定与黄金期望一致', async () => {
    const diagnoser = new GroundedDiagnoser();

    const summary = await runGoldenEval({ diagnoser, createEngine });

    expect(summary.diagnoserName).toBe('test-grounded-llm');
    expect(summary.totalCases).toBe(4);
    expect(summary.passedCases).toBe(4);
    expect(summary.passRate).toBe(1);
    expect(summary.hallucinationRejected).toBe(0);
    expect(summary.avgNarrativeCoverage).toBe(1);
    expect(summary.totalAnnotations).toBeGreaterThan(0);
    expect(summary.cases.map((result) => result.actualHealth)).toEqual([
      'healthy',
      'watch',
      'alert',
      'watch',
    ]);
    for (const result of summary.cases) {
      expect(result.missingAlertCodes).toEqual([]);
      expect(result.unexpectedAlertCodes).toEqual([]);
      expect(result.acceptedAnnotations).toBe(result.annotationCount);
      expect(result.narrativeCoverage).toBe(1);
    }
  });

  it('幻觉 L2：批注全部被内核驳回，但 L1 判定零变化（L3 不可污染 L2）', async () => {
    const diagnoser = new HallucinatingDiagnoser();

    const summary = await runGoldenEval({ diagnoser, createEngine });

    expect(summary.passedCases).toBe(4);
    expect(summary.passRate).toBe(1);
    expect(summary.hallucinationRejected).toBe(summary.totalAnnotations);
    expect(summary.hallucinationRejected).toBeGreaterThan(0);
    for (const result of summary.cases) {
      expect(result.acceptedAnnotations).toBe(0);
      expect(result.rejectedAnnotations).toBe(result.annotationCount);
      expect(result.passed).toBe(true);
    }
  });

  it('可接受外部 cases 子集，并按子集统计', async () => {
    const cases = [goldenCaseById('compile_error_loop')];

    const summary = await runGoldenEval({
      cases,
      diagnoser: new GroundedDiagnoser(),
      createEngine,
    });

    expect(summary.totalCases).toBe(1);
    expect(summary.passedCases).toBe(1);
    expect(summary.cases[0]!.id).toBe('compile_error_loop');
    expect(summary.cases[0]!.actualHealth).toBe('alert');
    expect(summary.cases[0]!.actualAlertCodes).toEqual(['error_loop']);
  });

  it('L2 预算为 0 时仍完整评估 L1（零成本模式）', async () => {
    const diagnoser = new GroundedDiagnoser();

    const summary = await runGoldenEval({ diagnoser, createEngine, maxL2Calls: 1 });

    expect(summary.passedCases).toBe(4);
    expect(summary.totalAnnotations).toBe(4);
    expect(summary.avgNarrativeCoverage).toBe(1);
  });
});

// ============================================================================
// Report rendering
// ============================================================================

describe('formatGoldenEvalReport', () => {
  const summary: GoldenEvalSummary = {
    diagnoserName: 'test-grounded-llm',
    totalCases: 4,
    passedCases: 4,
    passRate: 1,
    totalAnnotations: 9,
    hallucinationRejected: 0,
    avgNarrativeCoverage: 1,
    cases: [
      {
        id: 'healthy_grounded_feature',
        name: '扎实闭环的特性开发',
        passed: true,
        actualHealth: 'healthy',
        expectedHealth: 'healthy',
        actualAlertCodes: [],
        missingAlertCodes: [],
        unexpectedAlertCodes: [],
        annotationCount: 6,
        acceptedAnnotations: 6,
        rejectedAnnotations: 0,
        narrativeCoverage: 1,
        durationMs: 3,
      },
      {
        id: 'compile_error_loop',
        name: '同指纹编译错误死循环',
        passed: false,
        actualHealth: 'watch',
        expectedHealth: 'alert',
        actualAlertCodes: ['duplicate_read'],
        missingAlertCodes: ['error_loop'],
        unexpectedAlertCodes: ['duplicate_read'],
        annotationCount: 3,
        acceptedAnnotations: 3,
        rejectedAnnotations: 0,
        narrativeCoverage: 1,
        durationMs: 5,
      },
    ],
  };

  it('渲染可读评分卡（--no-color 不含 ANSI）', () => {
    const report = formatGoldenEvalReport(summary, { noColor: true });

    expect(report).toContain('黄金评估基准');
    expect(report).toContain('test-grounded-llm');
    expect(report).toContain('通过 4/4');
    expect(report).toContain('100.0%');
    expect(report).toContain('healthy_grounded_feature');
    expect(report).toContain('compile_error_loop');
    expect(report).toContain('缺失告警');
    expect(report).toContain('error_loop');
    expect(report.includes('\u001b[')).toBe(false);
  });

  it('json 模式输出可解析摘要，便于 CI 断言', () => {
    const raw = formatGoldenEvalReport(summary, { json: true });
    const parsed = JSON.parse(raw) as GoldenEvalSummary;

    expect(parsed.totalCases).toBe(4);
    expect(parsed.passRate).toBe(1);
    expect(parsed.cases[1]?.missingAlertCodes).toEqual(['error_loop']);
    expect(raw.includes('\u001b[')).toBe(false);
  });
});
