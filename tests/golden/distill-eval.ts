import {
  isForbiddenBroadRegex,
  runDistillationPipeline,
  type AtomDetectorId,
  type AtomTargetLayer,
  type DistillationPipelineInput,
  type DistillationPipelineResult,
  type GateDecisionStep,
  type LegacyAssetAuditFinding,
} from '../../src/domain/distillation/index.js';

export type DistillCaseCategory =
  | 'positive_rule'
  | 'negative_noise'
  | 'redline_guard';

export interface StrictComparisonExpectation {
  readonly expectedRejectedGateId: string;
  readonly expectedRejectedReasonCode: string;
  readonly expectedReasonContains?: readonly string[];
}

export interface DistillCaseExpectation {
  /**
   * 样本极性预期：`true` 表示应至少产出 1 条可用候选（正样本），
   * `false` 表示应产出 0 条候选（负样本），`undefined` 表示专项审计/迁移红线用例（不计入二分类 FP/FN）。
   */
  readonly expectedAccepted?: boolean;
  readonly expectedCandidateCount?: number;
  readonly expectedLayers?: readonly AtomTargetLayer[];
  readonly expectedDetectorId?: AtomDetectorId;
  readonly expectDowngradedFromL3?: boolean;
  readonly expectNonEmptyL3Pattern?: boolean;
  readonly forbiddenL3Patterns?: readonly string[];
  readonly expectPolicyRuleCommandMatches?: readonly string[];
  readonly expectPolicyRuleCommandNotMatches?: readonly string[];
  readonly expectLivePrompt?: boolean;
  readonly expectTriggeredInLiveFlow?: boolean;
  readonly expectShadowVerified?: boolean;
  readonly expectMatchedPastIncidents?: number;
  readonly expectOverBroadWarning?: boolean;
  readonly expectCanAutoPromote?: boolean;
  readonly expectedRejectedGateId?: string;
  readonly expectedRejectedReasonCode?: string;
  readonly expectedRejectedReasonContains?: readonly string[];
  readonly expectLegacyAuditCodes?: readonly LegacyAssetAuditFinding['code'][];
  readonly expectLegacyAuditActions?: readonly LegacyAssetAuditFinding['suggestedAction'][];
  readonly expectMigrationNoticeContains?: readonly string[];
  readonly expectMigratedRejectedCount?: number;
  readonly strictComparisonExpect?: StrictComparisonExpectation;
}

export interface DistillGoldenCase {
  readonly id: string;
  readonly title: string;
  readonly category: DistillCaseCategory;
  readonly input: DistillationPipelineInput;
  readonly expect: DistillCaseExpectation;
}

export interface DistillCaseEvalResult {
  readonly id: string;
  readonly title: string;
  readonly category: DistillCaseCategory;
  readonly expectedAccepted?: boolean;
  readonly observedAccepted: boolean;
  readonly passed: boolean;
  readonly failures: readonly string[];
  readonly broadRegexViolations: number;
  readonly dishonestReplayViolations: number;
  readonly activeAssetSilentLossViolations: number;
  readonly missingTraceViolations: number;
  readonly result: DistillationPipelineResult;
}

export interface DistillSuiteReport {
  readonly total: number;
  readonly passed: number;
  readonly failed: number;
  readonly positiveTotal: number;
  readonly negativeTotal: number;
  readonly truePositives: number;
  readonly falsePositives: number;
  readonly trueNegatives: number;
  readonly falseNegatives: number;
  readonly precision: number;
  readonly recall: number;
  readonly negativeFalsePassRate: number;
  readonly broadRegexViolations: number;
  readonly dishonestReplayViolations: number;
  readonly activeAssetSilentLossViolations: number;
  readonly missingTraceViolations: number;
  readonly results: readonly DistillCaseEvalResult[];
}

const CJK_CHAR_RE = /[\u4e00-\u9fff]/u;

function hasChineseTrace(trace: readonly GateDecisionStep[]): boolean {
  if (trace.length === 0) return false;
  return trace.every(
    (step) =>
      step.gateId.trim().length > 0 &&
      CJK_CHAR_RE.test(step.gateLabel) &&
      CJK_CHAR_RE.test(step.reason),
  );
}

function checkHonestShadowReplay(
  result: DistillationPipelineResult,
  input: DistillationPipelineInput,
): number {
  let violations = 0;
  const history = input.historyCommands ?? [];

  for (const cand of result.candidates) {
    const replay = cand.shadowReplay;
    if (cand.targetLayer === 'L3' && cand.policyRule?.kind === 'command_guard') {
      let matchedFailed = 0;
      let matchedNormal = 0;
      const scopedHistory =
        cand.scope === 'project' && cand.projectKey
          ? history.filter((h) => !h.projectKey || h.projectKey === cand.projectKey)
          : history;

      try {
        const re = new RegExp(cand.policyRule.pattern, 'i');
        for (const item of scopedHistory) {
          if (!re.test(item.command)) continue;
          if (item.failed) matchedFailed += 1;
          else matchedNormal += 1;
        }
      } catch {
        violations += 1;
      }

      if (replay.matchedPastIncidents !== matchedFailed) {
        violations += 1;
      }
      if (replay.potentialFalsePositives !== matchedNormal) {
        violations += 1;
      }
      if (matchedFailed === 0 && (replay.verified || cand.canAutoPromote)) {
        violations += 1;
      }
      const total = matchedFailed + matchedNormal;
      const fpRate = total > 0 ? matchedNormal / total : 0;
      if (matchedNormal >= 2 && fpRate > 0.3) {
        if (!replay.overBroadWarning || cand.canAutoPromote) {
          violations += 1;
        }
      }
    } else {
      if (replay.matchedPastIncidents !== 0 || replay.verified) {
        violations += 1;
      }
    }
  }

  return violations;
}

function checkBroadRegexViolations(
  result: DistillationPipelineResult,
  forbiddenPatterns: readonly string[] = [],
): number {
  let violations = 0;
  for (const cand of result.candidates) {
    if (cand.targetLayer !== 'L3') continue;
    const pattern = cand.policyRule?.pattern ?? '';
    if (pattern.trim().length === 0) {
      violations += 1;
      continue;
    }
    if (isForbiddenBroadRegex(pattern).forbidden) {
      violations += 1;
    }
    if (forbiddenPatterns.includes(pattern)) {
      violations += 1;
    }
  }
  return violations;
}

function checkActiveAssetSilentLoss(
  result: DistillationPipelineResult,
  input: DistillationPipelineInput,
): number {
  let violations = 0;
  const activeCount = input.activeAssets?.length ?? 0;
  const legacyPending = (input.legacyPendingCandidates ?? []).filter(
    (c) => c.migratedFromLegacy ?? true,
  );

  if ((input.previousEngineVersion ?? 2) < 2 && legacyPending.length > 0) {
    if (!result.migrationNotice) {
      violations += 1;
    } else if (result.migrationNotice.preservedActiveAssetCount !== activeCount) {
      violations += 1;
    }
  }

  const candidateIds = new Set(result.candidates.map((c) => c.atomId));
  const pendingIds = new Set(result.pendingSemanticBatch.map((p) => p.atomId));
  const rejectedMap = new Map(result.rejected.map((r) => [r.atomId, r]));

  for (const legacy of legacyPending) {
    if (candidateIds.has(legacy.atomId) || pendingIds.has(legacy.atomId)) continue;
    const rej = rejectedMap.get(legacy.atomId);
    if (!rej || rej.migratedFromLegacy !== true) {
      violations += 1;
    }
  }

  return violations;
}

function checkMissingTraces(result: DistillationPipelineResult): number {
  let violations = 0;
  for (const cand of result.candidates) {
    if (!hasChineseTrace(cand.trace)) {
      violations += 1;
    }
  }
  for (const rej of result.rejected) {
    if (!hasChineseTrace(rej.trace) || !CJK_CHAR_RE.test(rej.filteredReason)) {
      violations += 1;
    }
  }
  return violations;
}

function evaluateCase(testCase: DistillGoldenCase): DistillCaseEvalResult {
  const result = runDistillationPipeline(testCase.input);
  const exp = testCase.expect;
  const failures: string[] = [];

  const observedAccepted = result.candidates.length > 0;

  let broadRegexViolations = checkBroadRegexViolations(result, exp.forbiddenL3Patterns);
  let dishonestReplayViolations = checkHonestShadowReplay(result, testCase.input);
  let activeAssetSilentLossViolations = checkActiveAssetSilentLoss(result, testCase.input);
  let missingTraceViolations = checkMissingTraces(result);

  if (exp.expectedAccepted !== undefined && observedAccepted !== exp.expectedAccepted) {
    failures.push(
      `expectedAccepted: expected ${String(exp.expectedAccepted)}, got ${String(observedAccepted)} (candidates=${result.candidates.length})`,
    );
  }

  if (
    exp.expectedCandidateCount !== undefined &&
    result.candidates.length !== exp.expectedCandidateCount
  ) {
    failures.push(
      `candidateCount: expected ${exp.expectedCandidateCount}, got ${result.candidates.length}`,
    );
  }

  if (exp.expectedLayers !== undefined) {
    if (result.candidates.length === 0) {
      failures.push(`expectedLayers: expected [${exp.expectedLayers.join(', ')}], got 0 candidates`);
    } else {
      for (const cand of result.candidates) {
        if (!exp.expectedLayers.includes(cand.targetLayer)) {
          failures.push(
            `targetLayer(${cand.atomId}): expected one of [${exp.expectedLayers.join(', ')}], got ${cand.targetLayer}`,
          );
        }
      }
    }
  }

  if (exp.expectedDetectorId !== undefined) {
    const matched = result.candidates.some((c) => c.detectorId === exp.expectedDetectorId);
    if (!matched) {
      failures.push(`expectedDetectorId: expected candidate from ${exp.expectedDetectorId}`);
    }
  }

  if (exp.expectDowngradedFromL3) {
    const hasDowngrade = result.candidates.some(
      (c) => c.targetLayer === 'L1' && Boolean(c.downgradedFromL3Reason) && c.policyRule === undefined,
    );
    if (!hasDowngrade) {
      failures.push('expectDowngradedFromL3: expected L1 candidate with downgradedFromL3Reason and no policyRule');
    }
  }

  if (exp.expectNonEmptyL3Pattern) {
    const hasValidL3 = result.candidates.some(
      (c) =>
        c.targetLayer === 'L3' &&
        Boolean(c.policyRule?.pattern && c.policyRule.pattern.trim().length > 0),
    );
    if (!hasValidL3) {
      failures.push('expectNonEmptyL3Pattern: expected at least one L3 candidate with non-empty pattern');
    }
  }

  if (exp.expectPolicyRuleCommandMatches !== undefined) {
    const rules = result.candidates.map((c) => c.policyRule).filter((r) => r !== undefined);
    if (rules.length === 0) {
      failures.push('expectPolicyRuleCommandMatches: no compiled policyRule found');
    } else {
      for (const cmd of exp.expectPolicyRuleCommandMatches) {
        const hit = rules.some((r) => new RegExp(r.pattern, 'i').test(cmd));
        if (!hit) {
          failures.push(`policyRule: expected pattern to match ${JSON.stringify(cmd)}`);
        }
      }
    }
  }

  if (exp.expectPolicyRuleCommandNotMatches !== undefined) {
    const rules = result.candidates.map((c) => c.policyRule).filter((r) => r !== undefined);
    for (const cmd of exp.expectPolicyRuleCommandNotMatches) {
      const hit = rules.some((r) => new RegExp(r.pattern, 'i').test(cmd));
      if (hit) {
        failures.push(`policyRule: expected pattern NOT to match ${JSON.stringify(cmd)}`);
      }
    }
  }

  if (exp.expectLivePrompt !== undefined) {
    const hasPrompt = result.livePrompts.length > 0;
    if (hasPrompt !== exp.expectLivePrompt) {
      failures.push(
        `expectLivePrompt: expected ${String(exp.expectLivePrompt)}, got ${result.livePrompts.length} prompts`,
      );
    }
  }

  if (exp.expectTriggeredInLiveFlow !== undefined) {
    const matched = result.candidates.some(
      (c) => c.triggeredInLiveFlow === exp.expectTriggeredInLiveFlow,
    );
    if (!matched) {
      failures.push(
        `expectTriggeredInLiveFlow: expected candidate with triggeredInLiveFlow=${String(exp.expectTriggeredInLiveFlow)}`,
      );
    }
  }

  if (exp.expectShadowVerified !== undefined) {
    const matched = result.candidates.some(
      (c) => c.shadowReplay.verified === exp.expectShadowVerified,
    );
    if (!matched) {
      failures.push(
        `expectShadowVerified: expected shadowReplay.verified=${String(exp.expectShadowVerified)}`,
      );
    }
  }

  if (exp.expectMatchedPastIncidents !== undefined) {
    const matched = result.candidates.some(
      (c) => c.shadowReplay.matchedPastIncidents === exp.expectMatchedPastIncidents,
    );
    if (!matched) {
      failures.push(
        `expectMatchedPastIncidents: expected ${exp.expectMatchedPastIncidents}, got [${result.candidates.map((c) => c.shadowReplay.matchedPastIncidents).join(', ')}]`,
      );
    }
  }

  if (exp.expectOverBroadWarning !== undefined) {
    const hasWarn = result.candidates.some((c) => Boolean(c.shadowReplay.overBroadWarning));
    if (hasWarn !== exp.expectOverBroadWarning) {
      failures.push(
        `expectOverBroadWarning: expected ${String(exp.expectOverBroadWarning)}, got ${String(hasWarn)}`,
      );
    }
  }

  if (exp.expectCanAutoPromote !== undefined) {
    const matched = result.candidates.some((c) => c.canAutoPromote === exp.expectCanAutoPromote);
    if (!matched) {
      failures.push(
        `expectCanAutoPromote: expected canAutoPromote=${String(exp.expectCanAutoPromote)}`,
      );
    }
  }

  if (exp.expectedRejectedGateId !== undefined) {
    const hasGate = result.rejected.some((r) =>
      r.trace.some((t) => t.gateId === exp.expectedRejectedGateId && t.outcome === 'reject'),
    );
    if (!hasGate) {
      failures.push(
        `expectedRejectedGateId: expected rejection at gate ${exp.expectedRejectedGateId}`,
      );
    }
  }

  if (exp.expectedRejectedReasonCode !== undefined) {
    const hasCode = result.rejected.some(
      (r) => r.filteredReasonCode === exp.expectedRejectedReasonCode,
    );
    if (!hasCode) {
      failures.push(
        `expectedRejectedReasonCode: expected ${exp.expectedRejectedReasonCode}, got [${result.rejected.map((r) => r.filteredReasonCode).join(', ')}]`,
      );
    }
  }

  if (exp.expectedRejectedReasonContains !== undefined) {
    for (const needle of exp.expectedRejectedReasonContains) {
      const hit = result.rejected.some((r) => r.filteredReason.includes(needle));
      if (!hit) {
        failures.push(`expectedRejectedReasonContains: expected rejected reason to include ${JSON.stringify(needle)}`);
      }
    }
  }

  if (exp.expectLegacyAuditCodes !== undefined) {
    for (const code of exp.expectLegacyAuditCodes) {
      if (!result.legacyAuditFindings.some((f) => f.code === code)) {
        failures.push(`expectLegacyAuditCodes: missing finding code ${code}`);
      }
    }
  }

  if (exp.expectLegacyAuditActions !== undefined) {
    for (const action of exp.expectLegacyAuditActions) {
      if (!result.legacyAuditFindings.some((f) => f.suggestedAction === action)) {
        failures.push(`expectLegacyAuditActions: missing suggestedAction ${action}`);
      }
    }
  }

  if (exp.expectMigrationNoticeContains !== undefined) {
    const msg = result.migrationNotice?.message ?? '';
    if (!msg) {
      failures.push('expectMigrationNoticeContains: migrationNotice is missing');
    } else {
      for (const needle of exp.expectMigrationNoticeContains) {
        if (!msg.includes(needle)) {
          failures.push(`migrationNotice: expected to contain ${JSON.stringify(needle)}, got ${JSON.stringify(msg)}`);
        }
      }
    }
  }

  if (exp.expectMigratedRejectedCount !== undefined) {
    const count = result.rejected.filter((r) => r.migratedFromLegacy === true).length;
    if (count !== exp.expectMigratedRejectedCount) {
      failures.push(
        `expectMigratedRejectedCount: expected ${exp.expectMigratedRejectedCount}, got ${count}`,
      );
    }
  }

  if (exp.strictComparisonExpect !== undefined) {
    const strictRes = runDistillationPipeline({
      ...testCase.input,
      policy: {
        ...testCase.input.policy,
        strictness: 'strict',
      },
    });
    broadRegexViolations += checkBroadRegexViolations(strictRes, exp.forbiddenL3Patterns);
    dishonestReplayViolations += checkHonestShadowReplay(strictRes, testCase.input);
    activeAssetSilentLossViolations += checkActiveAssetSilentLoss(strictRes, testCase.input);
    missingTraceViolations += checkMissingTraces(strictRes);

    if (strictRes.candidates.length !== 0) {
      failures.push(
        `strictComparisonExpect: expected 0 candidates under strict mode, got ${strictRes.candidates.length}`,
      );
    }
    const strictRej = strictRes.rejected.find(
      (r) => r.filteredReasonCode === exp.strictComparisonExpect!.expectedRejectedReasonCode,
    );
    if (!strictRej) {
      failures.push(
        `strictComparisonExpect: expected rejected reasonCode ${exp.strictComparisonExpect.expectedRejectedReasonCode}`,
      );
    } else {
      const gateMatched = strictRej.trace.some(
        (t) =>
          t.gateId === exp.strictComparisonExpect!.expectedRejectedGateId &&
          t.outcome === 'reject',
      );
      if (!gateMatched) {
        failures.push(
          `strictComparisonExpect: expected gate ${exp.strictComparisonExpect.expectedRejectedGateId} to reject`,
        );
      }
      for (const needle of exp.strictComparisonExpect.expectedReasonContains ?? []) {
        if (!strictRej.filteredReason.includes(needle)) {
          failures.push(
            `strictComparisonExpect: expected strict reason to contain ${JSON.stringify(needle)}`,
          );
        }
      }
    }
  }

  if (broadRegexViolations > 0) {
    failures.push(`broadRegexViolations: detected ${broadRegexViolations} broad/empty L3 regex(es)`);
  }
  if (dishonestReplayViolations > 0) {
    failures.push(`dishonestReplayViolations: detected ${dishonestReplayViolations} dishonest replay(s)`);
  }
  if (activeAssetSilentLossViolations > 0) {
    failures.push(
      `activeAssetSilentLossViolations: detected ${activeAssetSilentLossViolations} silent asset/migration loss(es)`,
    );
  }
  if (missingTraceViolations > 0) {
    failures.push(`missingTraceViolations: detected ${missingTraceViolations} missing/non-Chinese trace(s)`);
  }

  return {
    id: testCase.id,
    title: testCase.title,
    category: testCase.category,
    expectedAccepted: exp.expectedAccepted,
    observedAccepted,
    passed: failures.length === 0,
    failures,
    broadRegexViolations,
    dishonestReplayViolations,
    activeAssetSilentLossViolations,
    missingTraceViolations,
    result,
  };
}

export function evaluateDistillSuite(cases: readonly DistillGoldenCase[]): DistillSuiteReport {
  const results = cases.map(evaluateCase);

  let passed = 0;
  let positiveTotal = 0;
  let negativeTotal = 0;
  let truePositives = 0;
  let falsePositives = 0;
  let trueNegatives = 0;
  let falseNegatives = 0;
  let broadRegexViolations = 0;
  let dishonestReplayViolations = 0;
  let activeAssetSilentLossViolations = 0;
  let missingTraceViolations = 0;

  for (const r of results) {
    if (r.passed) passed += 1;
    broadRegexViolations += r.broadRegexViolations;
    dishonestReplayViolations += r.dishonestReplayViolations;
    activeAssetSilentLossViolations += r.activeAssetSilentLossViolations;
    missingTraceViolations += r.missingTraceViolations;

    if (r.expectedAccepted === true) {
      positiveTotal += 1;
      if (r.observedAccepted) truePositives += 1;
      else falseNegatives += 1;
    } else if (r.expectedAccepted === false) {
      negativeTotal += 1;
      if (r.observedAccepted) falsePositives += 1;
      else trueNegatives += 1;
    }
  }

  const precision =
    truePositives + falsePositives > 0 ? truePositives / (truePositives + falsePositives) : 1;
  const recall =
    truePositives + falseNegatives > 0 ? truePositives / (truePositives + falseNegatives) : 1;
  const negativeFalsePassRate =
    negativeTotal > 0 ? falsePositives / negativeTotal : 0;

  return {
    total: results.length,
    passed,
    failed: results.length - passed,
    positiveTotal,
    negativeTotal,
    truePositives,
    falsePositives,
    trueNegatives,
    falseNegatives,
    precision,
    recall,
    negativeFalsePassRate,
    broadRegexViolations,
    dishonestReplayViolations,
    activeAssetSilentLossViolations,
    missingTraceViolations,
    results,
  };
}

export function formatDistillSuiteReport(report: DistillSuiteReport): string {
  const pct = (v: number): string => `${(v * 100).toFixed(1)}%`;
  return [
    `[Distill Golden Eval] total=${report.total}, passed=${report.passed}, failed=${report.failed}`,
    `  positive=${report.positiveTotal} (TP=${report.truePositives}, FN=${report.falseNegatives}), negative=${report.negativeTotal} (TN=${report.trueNegatives}, FP=${report.falsePositives})`,
    `  precision=${pct(report.precision)}, recall=${pct(report.recall)}, negativeFalsePassRate=${pct(report.negativeFalsePassRate)}`,
    `  redlines: broadRegex=${report.broadRegexViolations}, dishonestReplay=${report.dishonestReplayViolations}, activeAssetSilentLoss=${report.activeAssetSilentLossViolations}, missingTrace=${report.missingTraceViolations}`,
  ].join('\n');
}
