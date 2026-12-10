import { buildWaveHandoffSummary } from './conflict-and-handoff.js';
import {
  formatTopFileNames,
  GUARDRAIL_PRIORITY,
  isExemptDocOrConfigPath,
} from './quality-guard.js';
import type {
  DeliveryReceipt,
  EvidenceLevel,
  GuardrailAlert,
  HealthLevel,
  PolicyViolationItem,
  WorkWave,
  WorkspacePolicyEvaluation,
} from './types.js';

// ============================================================================
// Pure 0-Token Declarative Policy Reconciler
//
// Zero Node I/O, zero clocks, zero LLM calls, 100% deterministic.
// ============================================================================

function countMutatedSourceFiles(wave: WorkWave): number {
  const fromReceipt = wave.deliveryReceipt?.mutatedSourceFiles ?? 0;
  const fromCodeChanges = (wave.codeChanges ?? []).filter(
    (change) => !isExemptDocOrConfigPath(change.path),
  ).length;
  const fromTouched = wave.touchedFiles.filter(
    (filePath) => !isExemptDocOrConfigPath(filePath),
  ).length;
  return Math.max(fromReceipt, fromCodeChanges, fromTouched);
}

function buildContractViolationItem(
  gap: WorkspacePolicyEvaluation['contractGaps'][number],
): PolicyViolationItem {
  const topFiles = formatTopFileNames(gap.matchedFiles, 3);
  return {
    ruleId: gap.contractId,
    kind: 'contract',
    severity: 'amber',
    reason: `缺少项目验收：${gap.label}`,
    fixPrompt: `按仓库验收契约，改动 ${topFiles} 后需补跑 ${gap.verifyHint} 确认通过后再交付。`,
    ...(gap.assetId === undefined ? {} : { assetId: gap.assetId }),
  };
}

function buildContractGapPrompt(evaluation: WorkspacePolicyEvaluation): string {
  const hints: string[] = [];
  const matchedFiles: string[] = [];
  for (const gap of evaluation.contractGaps) {
    const hint = gap.verifyHint.trim();
    if (hint.length > 0 && !hints.includes(hint)) {
      hints.push(hint);
    }
    for (const filePath of gap.matchedFiles) {
      if (!matchedFiles.includes(filePath)) {
        matchedFiles.push(filePath);
      }
    }
  }
  const topFiles = formatTopFileNames(matchedFiles, 3);
  const hintClause = hints.length > 0 ? hints.join(' && ') : '对应验收命令';
  return `按仓库验收契约，改动 ${topFiles} 后需补跑 ${hintClause} 确认通过后再交付。`;
}

function reconcileRunningWave(
  wave: WorkWave,
  firstRed: PolicyViolationItem | undefined,
  firstAmber: PolicyViolationItem | undefined,
  allViolations: readonly PolicyViolationItem[],
): WorkWave {
  if (firstRed !== undefined) {
    const policyGuardrail: GuardrailAlert = {
      code: 'policy_violation',
      severity: 'red',
      proactiveBanner: true,
      reason: `违反项目规则：${firstRed.reason}`,
      steeringPrompt: firstRed.fixPrompt,
    };
    const shouldElevate =
      wave.activeGuardrail === undefined ||
      GUARDRAIL_PRIORITY['policy_violation'] >= GUARDRAIL_PRIORITY[wave.activeGuardrail.code];
    const activeGuardrail = shouldElevate ? policyGuardrail : wave.activeGuardrail;
    const activeAlertBanner = shouldElevate
      ? firstRed.reason
      : (wave.activeAlertBanner ?? firstRed.reason);
    return {
      ...wave,
      health: 'alert',
      activeGuardrail,
      activeAlertBanner,
      policyViolations: allViolations,
    };
  }

  if (firstAmber !== undefined) {
    const nextHealth: HealthLevel = wave.health === 'alert' ? 'alert' : 'watch';
    if (wave.activeGuardrail === undefined) {
      const policyGuardrail: GuardrailAlert = {
        code: 'policy_violation',
        severity: 'amber',
        proactiveBanner: false,
        reason: `规范提醒：${firstAmber.reason}`,
        steeringPrompt: firstAmber.fixPrompt,
      };
      return {
        ...wave,
        health: nextHealth,
        activeGuardrail: policyGuardrail,
        policyViolations: allViolations,
      };
    }
    return {
      ...wave,
      health: nextHealth,
      policyViolations: allViolations,
    };
  }

  return wave;
}

function reconcileFinishedWave(
  wave: WorkWave,
  evaluation: WorkspacePolicyEvaluation,
  firstRed: PolicyViolationItem | undefined,
  firstAmber: PolicyViolationItem | undefined,
  allViolations: readonly PolicyViolationItem[],
  workspaceCwd?: string,
): WorkWave {
  const mutatedSourceFiles = countMutatedSourceFiles(wave);
  const existingReceipt = wave.deliveryReceipt;
  let updatedWave: WorkWave;

  if (firstRed !== undefined) {
    const {
      sandboxBlocked: _ignoredSandboxBlocked,
      sandboxBlockedCommand: _ignoredSandboxBlockedCommand,
      ...baseReceipt
    } = existingReceipt ?? { mutatedSourceFiles };
    const nextReceipt: DeliveryReceipt = {
      ...baseReceipt,
      verdict: 'failing_exit',
      mutatedSourceFiles,
      summary: `改 ${mutatedSourceFiles} 文件 · 违反项目规则：${firstRed.reason}`,
      followUpPrompt: firstRed.fixPrompt,
      policyViolationCount: allViolations.length,
    };
    updatedWave = {
      ...wave,
      health: 'alert',
      evidenceLevel: 'failing_loop',
      deliveryReceipt: nextReceipt,
      policyViolations: allViolations,
    };
  } else if (
    evaluation.contractGaps.length > 0 &&
    existingReceipt?.verdict !== 'failing_exit'
  ) {
    const labels = evaluation.contractGaps.map((gap) => gap.label).join('、');
    const nextReceipt: DeliveryReceipt = {
      ...(existingReceipt ?? { mutatedSourceFiles }),
      verdict: 'unverified_mutation',
      mutatedSourceFiles,
      summary: `改 ${mutatedSourceFiles} 文件 · 缺少项目验收：${labels}`,
      followUpPrompt: buildContractGapPrompt(evaluation),
      policyViolationCount: allViolations.length,
    };
    updatedWave = {
      ...wave,
      health: 'watch',
      evidenceLevel: 'unverified_mutation',
      deliveryReceipt: nextReceipt,
      policyViolations: allViolations,
    };
  } else if (
    firstAmber !== undefined &&
    existingReceipt?.verdict !== 'failing_exit'
  ) {
    const shouldDowngrade =
      existingReceipt === undefined ||
      existingReceipt.verdict === 'verified_pass' ||
      existingReceipt.verdict === 'read_only';
    const nextReceipt: DeliveryReceipt = shouldDowngrade
      ? {
          ...(existingReceipt ?? { mutatedSourceFiles }),
          verdict: 'unverified_mutation',
          mutatedSourceFiles,
          summary: `改 ${mutatedSourceFiles} 文件 · 规范提醒：${firstAmber.reason}`,
          followUpPrompt: firstAmber.fixPrompt,
          policyViolationCount: allViolations.length,
        }
      : {
          ...existingReceipt,
          policyViolationCount: allViolations.length,
          ...(existingReceipt.followUpPrompt === undefined
            ? { followUpPrompt: firstAmber.fixPrompt }
            : {}),
        };
    const nextEvidenceLevel: EvidenceLevel =
      wave.evidenceLevel === 'verified_pass' || wave.evidenceLevel === 'static_only'
        ? 'unverified_mutation'
        : wave.evidenceLevel;
    updatedWave = {
      ...wave,
      health: 'watch',
      evidenceLevel: nextEvidenceLevel,
      deliveryReceipt: nextReceipt,
      policyViolations: allViolations,
    };
  } else if (existingReceipt !== undefined) {
    updatedWave = {
      ...wave,
      deliveryReceipt: {
        ...existingReceipt,
        policyViolationCount: allViolations.length,
      },
      policyViolations: allViolations,
    };
  } else {
    updatedWave = {
      ...wave,
      policyViolations: allViolations,
    };
  }

  const trimmedCwd = workspaceCwd?.trim();
  const handoffSummary = buildWaveHandoffSummary(
    updatedWave,
    trimmedCwd !== undefined && trimmedCwd.length > 0 ? { workspaceCwd: trimmedCwd } : undefined,
  );
  return handoffSummary === undefined ? updatedWave : { ...updatedWave, handoffSummary };
}

/**
 * Reconciles a WorkWave with declarative repository policy violations and delivery
 * contract gaps. Running waves elevate runtime guardrails; finished waves downgrade
 * delivery receipts and rebuild the Markdown handoff summary.
 */
export function reconcileWaveWithPolicy(
  wave: WorkWave,
  evaluation: WorkspacePolicyEvaluation,
  workspaceCwd?: string,
): WorkWave {
  if (evaluation.waveId !== wave.id) {
    return wave;
  }
  if (evaluation.codeViolations.length === 0 && evaluation.contractGaps.length === 0) {
    return wave;
  }

  const redViolations = evaluation.codeViolations.filter((item) => item.severity === 'red');
  const amberViolations = evaluation.codeViolations.filter((item) => item.severity !== 'red');
  const sortedCodeViolations: PolicyViolationItem[] = [...redViolations, ...amberViolations];
  const firstRed = redViolations[0];
  const firstAmber = amberViolations[0];

  const allViolations: PolicyViolationItem[] = [...sortedCodeViolations];
  if (!wave.isRunning) {
    for (const gap of evaluation.contractGaps) {
      allViolations.push(buildContractViolationItem(gap));
    }
  }

  if (allViolations.length === 0) {
    return wave;
  }

  if (wave.isRunning) {
    return reconcileRunningWave(wave, firstRed, firstAmber, allViolations);
  }

  return reconcileFinishedWave(wave, evaluation, firstRed, firstAmber, allViolations, workspaceCwd);
}
