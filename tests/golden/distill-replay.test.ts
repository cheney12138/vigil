import { describe, expect, it } from 'vitest';

import { DISTILL_GOLDEN_CASES } from './distill-cases.js';
import {
  evaluateDistillSuite,
  formatDistillSuiteReport,
} from './distill-eval.js';

describe('Distillation v2 Golden Evaluation Suite (Phase 0 Redline Gate)', () => {
  it('meets all >=24 golden cases and precision/recall/redline thresholds', () => {
    const report = evaluateDistillSuite(DISTILL_GOLDEN_CASES);
    console.info(formatDistillSuiteReport(report));

    expect(report.total).toBeGreaterThanOrEqual(24);
    expect(report.positiveTotal).toBeGreaterThanOrEqual(10);
    expect(report.negativeTotal).toBeGreaterThanOrEqual(10);

    expect(report.failed).toBe(0);
    expect(report.passed).toBe(report.total);

    expect(report.precision).toBeGreaterThanOrEqual(0.85);
    expect(report.recall).toBeGreaterThanOrEqual(0.85);
    expect(report.negativeFalsePassRate).toBeLessThanOrEqual(0.10);

    expect(report.broadRegexViolations).toBe(0);
    expect(report.dishonestReplayViolations).toBe(0);
    expect(report.activeAssetSilentLossViolations).toBe(0);
    expect(report.missingTraceViolations).toBe(0);
  });

  for (const distillCase of DISTILL_GOLDEN_CASES) {
    it(`[${distillCase.category}] ${distillCase.id}: ${distillCase.title}`, () => {
      const report = evaluateDistillSuite([distillCase]);
      const result = report.results[0];
      expect(result).toBeDefined();
      expect(result?.failures).toEqual([]);
      expect(result?.broadRegexViolations).toBe(0);
      expect(result?.dishonestReplayViolations).toBe(0);
      expect(result?.activeAssetSilentLossViolations).toBe(0);
      expect(result?.missingTraceViolations).toBe(0);
      expect(result?.passed).toBe(true);
    });
  }
});
