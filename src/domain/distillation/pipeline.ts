import { compileQualifiedAtom } from './compilers.js';
import {
  detectApprovalRejectAtoms,
  detectL1ViolationUpgradeAtoms,
  detectRealEnvTrapAtoms,
  detectSemanticCorrectionAtoms,
  detectWaveRollbackAtoms,
} from './detectors.js';
import { auditLegacyActiveAssets, buildUpgradeMigrationNotice } from './legacy-audit.js';
import { qualifyAtom, type QualificationContext } from './qualifiers.js';
import { verifyWithHonestShadowReplay } from './shadow-verifier.js';
import {
  normalizeDistillPolicyConfig,
  type DistilledCandidate,
  type DistillationPipelineInput,
  type DistillationPipelineResult,
  type LiveDistillPrompt,
  type RejectedAtomRecord,
  type SignalAtom,
} from './types.js';

function toCoreProjectKeySet(
  raw: DistillationPipelineInput['coreProjectKeys'],
): ReadonlySet<string> | undefined {
  if (raw === undefined) return undefined;
  if (raw instanceof Set) return raw;
  return new Set(raw);
}

/**
 * Vigil 资产与规则沉淀 v2 纯领域端到端管线：
 * Detectors → Qualifiers (7 道闸门) → Compilers → HonestShadowVerifier → LegacyAudit → LiveDistillPrompts
 */
export function runDistillationPipeline(
  input: DistillationPipelineInput,
): DistillationPipelineResult {
  const policy = normalizeDistillPolicyConfig(input.policy);
  const historyCommands = input.historyCommands ?? [];
  const windowDays = input.shadowWindowDays ?? 30;
  const activeAssets = input.activeAssets ?? [];

  const legacyAtomIds = new Set<string>();
  const allAtoms: SignalAtom[] = [
    ...detectApprovalRejectAtoms(input.approvalRejections ?? []),
    ...detectWaveRollbackAtoms(input.waveRollbacks ?? []),
    ...detectRealEnvTrapAtoms(input.envTrapInputs ?? []),
    ...detectL1ViolationUpgradeAtoms(input.l1Violations ?? []),
    ...detectSemanticCorrectionAtoms(input.semanticCorrections ?? []),
    ...(input.prebuiltAtoms ?? []),
  ];

  for (const legacyCand of input.legacyPendingCandidates ?? []) {
    if (legacyCand.migratedFromLegacy ?? true) {
      legacyAtomIds.add(legacyCand.atomId);
    }
    allAtoms.push(legacyCand);
  }

  const seenAtomIds = new Set<string>();
  const uniqueAtoms: SignalAtom[] = [];
  for (const atom of allAtoms) {
    if (seenAtomIds.has(atom.atomId)) continue;
    seenAtomIds.add(atom.atomId);
    uniqueAtoms.push(atom);
  }

  const qualCtx: QualificationContext = {
    policy,
    coreProjectKeys: toCoreProjectKeySet(input.coreProjectKeys),
    dismissedMemories: input.dismissedMemories ?? [],
    hasLlmConfigured: input.hasLlmConfigured ?? false,
    existingRuleDocs: input.existingRuleDocs ?? [],
  };

  const candidates: DistilledCandidate[] = [];
  const rejected: RejectedAtomRecord[] = [];
  const pendingSemanticBatch: SignalAtom[] = [];
  let filteredLegacyCandidateCount = 0;

  for (const atom of uniqueAtoms) {
    const qualified = qualifyAtom(atom, qualCtx);
    const isLegacy = legacyAtomIds.has(atom.atomId);

    if (qualified.accepted) {
      const compiled = compileQualifiedAtom(qualified);
      const shadowReplay = verifyWithHonestShadowReplay(
        compiled,
        historyCommands,
        windowDays,
      );
      const canAutoPromote =
        !shadowReplay.overBroadWarning &&
        (compiled.targetLayer === 'L3'
          ? shadowReplay.verified
          : compiled.distinctSessions >= 2 || compiled.totalOccurrences >= 2);

      candidates.push({
        ...compiled,
        shadowReplay,
        canAutoPromote,
        triggeredInLiveFlow: atom.triggeredInLiveFlow,
      });
      continue;
    }

    if (qualified.pendingSemanticJudge) {
      if (
        policy.idleSemanticBudgetPerDay <= 0 ||
        pendingSemanticBatch.length < policy.idleSemanticBudgetPerDay
      ) {
        pendingSemanticBatch.push(atom);
      } else {
        const budgetReason = `已达到每日闲时模型精判配额上限（${policy.idleSemanticBudgetPerDay} 条/天），暂未入队`;
        if (isLegacy) filteredLegacyCandidateCount += 1;
        rejected.push({
          atomId: atom.atomId,
          detectorId: atom.detectorId,
          fingerprint: atom.fingerprint,
          projectName: atom.projectName,
          title: atom.preExistingVerdict?.normalizedTitle ?? atom.fingerprint,
          summary: atom.summary,
          filteredReasonCode: 'idle_semantic_budget_exceeded',
          filteredReason: budgetReason,
          trace: qualified.trace,
          migratedFromLegacy: isLegacy ? true : undefined,
          latestAt: atom.latestAt,
        });
      }
      continue;
    }

    const lastStep = qualified.trace[qualified.trace.length - 1];
    const filteredReason = lastStep?.reason ?? '未通过质量闸门筛选';
    if (isLegacy) {
      filteredLegacyCandidateCount += 1;
    }

    rejected.push({
      atomId: atom.atomId,
      detectorId: atom.detectorId,
      fingerprint: atom.fingerprint,
      projectName: atom.projectName,
      title: atom.preExistingVerdict?.normalizedTitle ?? atom.fingerprint,
      summary: atom.summary,
      filteredReasonCode: qualified.filteredReasonCode ?? 'rejected',
      filteredReason,
      trace: qualified.trace,
      migratedFromLegacy: isLegacy ? true : undefined,
      latestAt: atom.latestAt,
    });
  }

  const legacyAuditFindings = auditLegacyActiveAssets(
    activeAssets,
    historyCommands,
    input.nowMs,
  );

  const migrationNotice = buildUpgradeMigrationNotice({
    previousEngineVersion: input.previousEngineVersion,
    currentEngineVersion: policy.engineVersion,
    preservedActiveAssetCount: activeAssets.length,
    filteredLegacyCandidateCount,
  });

  const livePrompts: LiveDistillPrompt[] = [];
  if (policy.liveStripEnabled) {
    for (const candidate of candidates) {
      if (!candidate.triggeredInLiveFlow || candidate.shadowReplay.overBroadWarning) {
        continue;
      }
      livePrompts.push({
        promptId: `live:${candidate.atomId}`,
        atomId: candidate.atomId,
        detectorId: candidate.detectorId,
        projectName: candidate.projectName,
        targetLayer: candidate.targetLayer,
        headline: `发现高确定性规则信号：${candidate.title}`,
        actionLabel:
          candidate.targetLayer === 'L3' ? '生成 L3 精确拦截规则' : '生成 L1 规范草案',
        draft: candidate,
        createdAt: candidate.latestAt || input.nowMs,
      });
    }
  }

  return {
    policy,
    candidates,
    rejected,
    legacyAuditFindings,
    migrationNotice,
    livePrompts,
    pendingSemanticBatch,
  };
}
