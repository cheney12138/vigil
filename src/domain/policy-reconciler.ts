import { buildWaveHandoffSummary } from './conflict-and-handoff.js';
import { classifyFilePath } from './file-classifier.js';
import { formatTopFileNames, GUARDRAIL_PRIORITY } from './quality-guard.js';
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

function normalizePolicyFilePath(filePath: string, workspaceCwd?: string): string {
  let norm = filePath
    .trim()
    .replace(/\\/gu, '/')
    .replace(/^\.\//u, '')
    .replace(/\/+/gu, '/');
  if (norm.length === 0) {
    return '';
  }
  const cwd = workspaceCwd?.trim().replace(/\\/gu, '/').replace(/\/+/gu, '/').replace(/\/+$/u, '');
  if (cwd !== undefined && cwd.length > 0) {
    if (norm.startsWith(`${cwd}/`)) {
      norm = norm.slice(cwd.length + 1);
    } else {
      const altCwd = cwd.startsWith('/private/')
        ? cwd.slice('/private'.length)
        : `/private${cwd}`;
      if (norm.startsWith(`${altCwd}/`)) {
        norm = norm.slice(altCwd.length + 1);
      }
    }
  }
  return norm.replace(/^\.\//u, '');
}

function addPathDeduplicated(target: Set<string>, candidate: string): void {
  if (candidate.length === 0 || target.has(candidate)) {
    return;
  }
  const candidateIsAbs = candidate.startsWith('/');
  for (const existing of target) {
    const existingIsAbs = existing.startsWith('/');
    if (!candidateIsAbs && existingIsAbs && existing.endsWith(`/${candidate}`)) {
      return;
    }
    if (candidateIsAbs && !existingIsAbs && candidate.endsWith(`/${existing}`)) {
      target.delete(existing);
      target.add(candidate);
      return;
    }
  }
  target.add(candidate);
}

function matchesNormalizedPathSet(candidate: string, pathSet: ReadonlySet<string>): boolean {
  if (pathSet.has(candidate)) {
    return true;
  }
  const candidateIsAbs = candidate.startsWith('/');
  for (const entry of pathSet) {
    const entryIsAbs = entry.startsWith('/');
    if (candidateIsAbs && !entryIsAbs && candidate.endsWith(`/${entry}`)) {
      return true;
    }
    if (!candidateIsAbs && entryIsAbs && entry.endsWith(`/${candidate}`)) {
      return true;
    }
  }
  return false;
}

function collectVisibleMutatedFiles(wave: WorkWave, workspaceCwd?: string): string[] {
  const seen = new Set<string>();
  for (const change of wave.codeChanges ?? []) {
    const norm = normalizePolicyFilePath(change.path, workspaceCwd);
    if (norm.length > 0 && classifyFilePath(norm).isVisibleChange) {
      addPathDeduplicated(seen, norm);
    }
  }
  for (const filePath of wave.touchedFiles) {
    const norm = normalizePolicyFilePath(filePath, workspaceCwd);
    if (norm.length > 0 && classifyFilePath(norm).isVisibleChange) {
      addPathDeduplicated(seen, norm);
    }
  }
  return [...seen];
}

function countMutatedSourceFiles(
  wave: WorkWave,
  evaluation: WorkspacePolicyEvaluation,
  workspaceCwd?: string,
): number {
  const fromReceipt = wave.deliveryReceipt?.mutatedSourceFiles ?? 0;
  const unionPaths = new Set<string>();

  for (const change of wave.codeChanges ?? []) {
    const norm = normalizePolicyFilePath(change.path, workspaceCwd);
    if (norm.length > 0 && classifyFilePath(norm).countsForDefaultDeliveryGate) {
      addPathDeduplicated(unionPaths, norm);
    }
  }
  for (const filePath of wave.touchedFiles) {
    const norm = normalizePolicyFilePath(filePath, workspaceCwd);
    if (norm.length > 0 && classifyFilePath(norm).countsForDefaultDeliveryGate) {
      addPathDeduplicated(unionPaths, norm);
    }
  }
  for (const gap of evaluation.contractGaps) {
    for (const matchedFile of gap.matchedFiles) {
      const norm = normalizePolicyFilePath(matchedFile, workspaceCwd);
      if (norm.length > 0) {
        addPathDeduplicated(unionPaths, norm);
      }
    }
  }
  for (const violation of evaluation.codeViolations) {
    if (violation.filePath !== undefined) {
      const norm = normalizePolicyFilePath(violation.filePath, workspaceCwd);
      if (norm.length > 0) {
        addPathDeduplicated(unionPaths, norm);
      }
    }
  }

  return Math.max(fromReceipt, unionPaths.size);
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
  const mutatedSourceFiles = countMutatedSourceFiles(wave, evaluation, workspaceCwd);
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
  } else if (
    allViolations.length === 0 &&
    existingReceipt?.verdict === 'unverified_mutation' &&
    (evaluation.contractExemptFiles?.length ?? 0) > 0
  ) {
    const exemptSet = new Set(
      (evaluation.contractExemptFiles ?? [])
        .map((p) => normalizePolicyFilePath(p, workspaceCwd))
        .filter((p) => p.length > 0),
    );
    const visibleFiles = collectVisibleMutatedFiles(wave, workspaceCwd);
    const defaultGateFiles = visibleFiles.filter(
      (filePath) => classifyFilePath(filePath).countsForDefaultDeliveryGate,
    );
    const allDefaultGateExempt =
      defaultGateFiles.length > 0
        ? defaultGateFiles.every((filePath) => matchesNormalizedPathSet(filePath, exemptSet))
        : (existingReceipt.mutatedSourceFiles ?? 0) === 0 &&
          visibleFiles.some((filePath) => matchesNormalizedPathSet(filePath, exemptSet));

    if (!allDefaultGateExempt) {
      return wave;
    }

    const totalVisibleCount = visibleFiles.length;
    const {
      followUpPrompt: _ignoredFollowUpPrompt,
      uncoveredStacks: _ignoredUncoveredStacks,
      sandboxBlocked: _ignoredSandboxBlocked,
      sandboxBlockedCommand: _ignoredSandboxBlockedCommand,
      ...baseReceipt
    } = existingReceipt;
    const nextReceipt: DeliveryReceipt = {
      ...baseReceipt,
      verdict: 'read_only',
      mutatedSourceFiles: 0,
      mutatedNonCodeFiles: totalVisibleCount,
      verificationScope: 'none',
      summary: `改 ${totalVisibleCount} 文件 · 已由项目契约豁免编译验证`,
    };
    const nextHealth: HealthLevel =
      wave.health === 'watch' &&
      wave.activeGuardrail === undefined &&
      wave.stopAttribution?.blame !== 'llm'
        ? 'healthy'
        : wave.health;
    const nextEvidenceLevel: EvidenceLevel =
      wave.evidenceLevel === 'unverified_mutation' ? 'static_only' : wave.evidenceLevel;
    updatedWave = {
      ...wave,
      health: nextHealth,
      evidenceLevel: nextEvidenceLevel,
      deliveryReceipt: nextReceipt,
    };
    updatedWave = clearStalePolicyState(updatedWave, workspaceCwd);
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
function clearStalePolicyState(wave: WorkWave, workspaceCwd?: string): WorkWave {
  const hasStaleViolations = (wave.policyViolations?.length ?? 0) > 0;
  const hasStaleGuardrail = wave.activeGuardrail?.code === 'policy_violation';
  const hasStaleReceiptCount = (wave.deliveryReceipt?.policyViolationCount ?? 0) > 0;
  if (!hasStaleViolations && !hasStaleGuardrail && !hasStaleReceiptCount) {
    return wave;
  }

  const {
    policyViolations: _removedViolations,
    activeGuardrail: prevGuardrail,
    activeAlertBanner: prevBanner,
    deliveryReceipt: prevReceipt,
    ...rest
  } = wave;

  const nextGuardrail = hasStaleGuardrail ? undefined : prevGuardrail;
  const staleBannerMatches =
    hasStaleGuardrail &&
    prevBanner !== undefined &&
    (prevGuardrail?.reason.endsWith(prevBanner) ||
      wave.policyViolations?.some((v) => v.reason === prevBanner) === true);
  const nextBanner = staleBannerMatches ? undefined : prevBanner;

  let nextHealth: HealthLevel = wave.health;
  if (hasStaleGuardrail || hasStaleViolations || hasStaleReceiptCount) {
    if (nextGuardrail?.severity === 'red') {
      nextHealth = 'alert';
    } else if (nextGuardrail?.severity === 'amber') {
      nextHealth = 'watch';
    } else if (wave.stopAttribution?.blame === 'llm') {
      nextHealth = wave.health;
    } else if (prevReceipt?.verdict === 'failing_exit' && !hasStaleReceiptCount) {
      nextHealth = 'alert';
    } else {
      nextHealth = 'healthy';
    }
  }

  let nextReceipt = prevReceipt;
  if (prevReceipt !== undefined && hasStaleReceiptCount) {
    const { policyViolationCount: _removedCount, ...receiptRest } = prevReceipt;
    nextReceipt = receiptRest;
  }

  const cleaned: WorkWave = {
    ...rest,
    health: nextHealth,
    ...(nextGuardrail === undefined ? {} : { activeGuardrail: nextGuardrail }),
    ...(nextBanner === undefined ? {} : { activeAlertBanner: nextBanner }),
    ...(nextReceipt === undefined ? {} : { deliveryReceipt: nextReceipt }),
  };

  if (wave.isRunning) {
    return cleaned;
  }
  const trimmedCwd = workspaceCwd?.trim();
  const handoffSummary = buildWaveHandoffSummary(
    cleaned,
    trimmedCwd !== undefined && trimmedCwd.length > 0 ? { workspaceCwd: trimmedCwd } : undefined,
  );
  return handoffSummary === undefined ? cleaned : { ...cleaned, handoffSummary };
}

export function reconcileWaveWithPolicy(
  wave: WorkWave,
  evaluation: WorkspacePolicyEvaluation,
  workspaceCwd?: string,
): WorkWave {
  if (evaluation.waveId !== wave.id) {
    return wave;
  }
  const hasExemptFiles = (evaluation.contractExemptFiles?.length ?? 0) > 0;
  if (
    evaluation.codeViolations.length === 0 &&
    evaluation.contractGaps.length === 0 &&
    (!hasExemptFiles || wave.isRunning)
  ) {
    return clearStalePolicyState(wave, workspaceCwd);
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

  if (allViolations.length === 0 && (!hasExemptFiles || wave.isRunning)) {
    return wave;
  }

  if (wave.isRunning) {
    return reconcileRunningWave(wave, firstRed, firstAmber, allViolations);
  }

  return reconcileFinishedWave(wave, evaluation, firstRed, firstAmber, allViolations, workspaceCwd);
}
