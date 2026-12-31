/**
 * Vigil 资产与规则沉淀 v2（Pure Domain 6-Atom Distillation Kernel）类型定义。
 *
 * 严格纯领域内核：零 Node I/O、零 adapters/app 引用、零 LLM SDK、零系统时钟。
 */

export type AtomDetectorId =
  | 'approval_reject_exact'
  | 'wave_rollback_context'
  | 'real_env_trap'
  | 'l1_violation_upgrade'
  | 'semantic_correction'
  | 'workflow_skill';

export type AtomTargetLayer = 'L1' | 'L3';

export type DistillStrictness = 'strict' | 'standard';

export interface DistillPolicyConfig {
  readonly engineVersion: number;
  readonly strictness: DistillStrictness;
  readonly enabledDetectors: Readonly<Record<AtomDetectorId, boolean>>;
  readonly liveStripEnabled: boolean;
  readonly idleSemanticBudgetPerDay: number;
  readonly autoDeliveryContractsEnabled: boolean;
  readonly autoL2ScriptsEnabled: boolean;
}

export const ALL_ATOM_DETECTOR_IDS: readonly AtomDetectorId[] = [
  'approval_reject_exact',
  'wave_rollback_context',
  'real_env_trap',
  'l1_violation_upgrade',
  'semantic_correction',
  'workflow_skill',
] as const;

export const DEFAULT_DISTILL_POLICY_CONFIG: DistillPolicyConfig = {
  engineVersion: 2,
  strictness: 'strict',
  enabledDetectors: {
    approval_reject_exact: true,
    wave_rollback_context: true,
    real_env_trap: true,
    l1_violation_upgrade: true,
    semantic_correction: true,
    workflow_skill: false,
  },
  liveStripEnabled: true,
  idleSemanticBudgetPerDay: 0,
  autoDeliveryContractsEnabled: false,
  autoL2ScriptsEnabled: false,
};

export function normalizeDistillPolicyConfig(
  raw?: Partial<DistillPolicyConfig>,
): DistillPolicyConfig {
  const strictness: DistillStrictness =
    raw?.strictness === 'standard' ? 'standard' : 'strict';
  const budgetRaw = raw?.idleSemanticBudgetPerDay;
  const idleSemanticBudgetPerDay =
    typeof budgetRaw === 'number' && Number.isFinite(budgetRaw)
      ? Math.max(0, Math.floor(budgetRaw))
      : DEFAULT_DISTILL_POLICY_CONFIG.idleSemanticBudgetPerDay;

  const engineVersion =
    typeof raw?.engineVersion === 'number' && Number.isFinite(raw.engineVersion)
      ? Math.max(1, Math.floor(raw.engineVersion))
      : DEFAULT_DISTILL_POLICY_CONFIG.engineVersion;

  const rawWorkflowDetector = raw?.enabledDetectors?.workflow_skill;
  const rawAutoL2 = raw?.autoL2ScriptsEnabled;
  const workflowSkillEnabled =
    rawWorkflowDetector ??
    rawAutoL2 ??
    DEFAULT_DISTILL_POLICY_CONFIG.enabledDetectors.workflow_skill;
  const autoL2ScriptsEnabled =
    rawAutoL2 ??
    rawWorkflowDetector ??
    DEFAULT_DISTILL_POLICY_CONFIG.autoL2ScriptsEnabled;

  return {
    engineVersion,
    strictness,
    enabledDetectors: {
      approval_reject_exact:
        raw?.enabledDetectors?.approval_reject_exact ??
        DEFAULT_DISTILL_POLICY_CONFIG.enabledDetectors.approval_reject_exact,
      wave_rollback_context:
        raw?.enabledDetectors?.wave_rollback_context ??
        DEFAULT_DISTILL_POLICY_CONFIG.enabledDetectors.wave_rollback_context,
      real_env_trap:
        raw?.enabledDetectors?.real_env_trap ??
        DEFAULT_DISTILL_POLICY_CONFIG.enabledDetectors.real_env_trap,
      l1_violation_upgrade:
        raw?.enabledDetectors?.l1_violation_upgrade ??
        DEFAULT_DISTILL_POLICY_CONFIG.enabledDetectors.l1_violation_upgrade,
      semantic_correction:
        raw?.enabledDetectors?.semantic_correction ??
        DEFAULT_DISTILL_POLICY_CONFIG.enabledDetectors.semantic_correction,
      workflow_skill: workflowSkillEnabled,
    },
    liveStripEnabled:
      raw?.liveStripEnabled ?? DEFAULT_DISTILL_POLICY_CONFIG.liveStripEnabled,
    idleSemanticBudgetPerDay,
    autoDeliveryContractsEnabled:
      raw?.autoDeliveryContractsEnabled ??
      DEFAULT_DISTILL_POLICY_CONFIG.autoDeliveryContractsEnabled,
    autoL2ScriptsEnabled,
  };
}

export interface EvidenceAnchor {
  readonly sessionId?: string;
  readonly turnId?: string;
  readonly command?: string;
  readonly quote: string;
  readonly timestamp?: number;
  readonly projectName?: string;
}

export interface SemanticVerdictInput {
  readonly reusable: boolean;
  readonly confidence: number;
  readonly suggestedLayer: AtomTargetLayer;
  readonly normalizedTitle: string;
  readonly normalizedConstraint: string;
  readonly rationale: string;
  readonly modelId?: string;
}

export type AtomQualityFlag =
  | 'hollow_wave_rollback'
  | 'noise_error_signature'
  | 'normal_source_fix_cycle'
  | 'overly_generic_command'
  | 'casual_chatter_or_unstructured'
  | 'diff_review_feedback_not_command_guard'
  | 'ephemeral_git_branch_command';

export interface SignalAtom {
  readonly atomId: string;
  readonly detectorId: AtomDetectorId;
  readonly scope: 'global' | 'project';
  readonly projectKey?: string;
  readonly projectName: string;
  readonly fingerprint: string;
  readonly summary: string;
  readonly rawCommand?: string;
  readonly userReason?: string;
  readonly errorSignature?: string;
  readonly fixKind?: 'source_edit' | 'env_or_config' | 'command_flag' | 'unknown';
  readonly violatedAssetId?: string;
  readonly evidence: readonly EvidenceAnchor[];
  readonly distinctSessions: number;
  readonly totalOccurrences: number;
  readonly latestAt: number;
  readonly triggeredInLiveFlow: boolean;
  readonly preExistingVerdict?: SemanticVerdictInput;
  readonly qualityFlags?: readonly AtomQualityFlag[];
}

export interface GateDecisionStep {
  readonly gateId: string;
  readonly gateLabel: string;
  readonly outcome: 'pass' | 'reject' | 'skipped';
  readonly reason: string;
}

export interface QualifiedAtom {
  readonly atom: SignalAtom;
  readonly accepted: boolean;
  readonly trace: readonly GateDecisionStep[];
  readonly semanticVerdict?: SemanticVerdictInput;
  readonly filteredReasonCode?: string;
  readonly pendingSemanticJudge?: boolean;
}

export interface CompiledPolicyRule {
  readonly kind: 'command_guard' | 'code_rule';
  readonly action: 'confirm' | 'deny';
  readonly pattern: string;
  readonly files?: readonly string[];
  readonly reason: string;
  readonly displayTitle: string;
  readonly exactBoundarySummary: string;
}

export interface CompiledAtomDraft {
  readonly atomId: string;
  readonly detectorId: AtomDetectorId;
  readonly fingerprint: string;
  readonly targetLayer: AtomTargetLayer;
  readonly scope: 'global' | 'project';
  readonly projectKey?: string;
  readonly projectName: string;
  readonly title: string;
  readonly draftContent: string;
  readonly policyRule?: CompiledPolicyRule;
  readonly downgradedFromL3Reason?: string;
  readonly evidence: readonly EvidenceAnchor[];
  readonly distinctSessions: number;
  readonly totalOccurrences: number;
  readonly latestAt: number;
  readonly trace: readonly GateDecisionStep[];
}

export interface HonestShadowReplay {
  readonly windowDays: number;
  readonly scannedCommands: number;
  readonly matchedPastIncidents: number;
  readonly potentialFalsePositives: number;
  readonly falsePositiveRate: number | null;
  readonly sampleHits: readonly string[];
  readonly sampleFalsePositives: readonly string[];
  readonly verified: boolean;
  readonly overBroadWarning?: string;
  readonly headline: string;
}

export interface DistilledCandidate extends CompiledAtomDraft {
  readonly shadowReplay: HonestShadowReplay;
  readonly canAutoPromote: boolean;
  readonly triggeredInLiveFlow: boolean;
}

export interface RejectedAtomRecord {
  readonly atomId: string;
  readonly detectorId: AtomDetectorId;
  readonly fingerprint: string;
  readonly projectName: string;
  readonly title: string;
  readonly summary: string;
  readonly filteredReasonCode: string;
  readonly filteredReason: string;
  readonly trace: readonly GateDecisionStep[];
  readonly migratedFromLegacy?: boolean;
  readonly latestAt: number;
}

export interface LegacyActiveAssetInput {
  readonly assetId: string;
  readonly title: string;
  readonly targetLayer: 'L1' | 'L2' | 'L3';
  readonly scope: 'global' | 'project';
  readonly projectName: string;
  readonly pattern?: string;
  readonly draftContent: string;
  readonly createdAt: number;
  readonly triggerCount: number;
  readonly falsePositiveCount: number;
  readonly manualAllowCount: number;
  readonly lastTriggeredAt?: number;
}

export type LegacyAssetAuditCode =
  | 'overbroad_regex'
  | 'high_false_positive'
  | 'hardcoded_l2_script'
  | 'dormant_rule'
  | 'vague_rule';

export interface LegacyAssetAuditFinding {
  readonly assetId: string;
  readonly title: string;
  readonly targetLayer: 'L1' | 'L2' | 'L3';
  readonly severity: 'warn' | 'info';
  readonly code: LegacyAssetAuditCode;
  readonly reason: string;
  readonly suggestedAction: 'keep' | 'narrow' | 'uninstall';
  readonly suggestedNarrowPattern?: string;
}

export interface UpgradeMigrationNotice {
  readonly fromEngineVersion: number;
  readonly toEngineVersion: number;
  readonly preservedActiveAssetCount: number;
  readonly filteredLegacyCandidateCount: number;
  readonly message: string;
}

export interface LiveDistillPrompt {
  readonly promptId: string;
  readonly atomId: string;
  readonly detectorId: AtomDetectorId;
  readonly projectName: string;
  readonly targetLayer: AtomTargetLayer;
  readonly headline: string;
  readonly actionLabel: string;
  readonly draft: DistilledCandidate;
  readonly createdAt: number;
}

export interface HistoricalCommandSample {
  readonly command: string;
  readonly failed: boolean;
  readonly projectKey?: string;
  readonly timestamp?: number;
}

export interface DismissedNegativeMemory {
  readonly fingerprint: string;
  readonly detectorId?: AtomDetectorId;
  readonly reason: 'one_off' | 'too_broad' | 'low_value' | 'covered' | 'other';
  readonly summary?: string;
  readonly dismissedAt: number;
}

export interface ExistingRuleDocument {
  readonly id?: string;
  readonly title: string;
  readonly content: string;
  readonly scope?: 'global' | 'project';
  readonly projectKey?: string;
}

export interface ApprovalRejectInput {
  readonly sessionId?: string;
  readonly turnId?: string;
  readonly projectKey?: string;
  readonly projectName: string;
  readonly scope?: 'global' | 'project';
  readonly command: string;
  readonly reason?: string;
  readonly decision?: 'reject' | 'return_with_reason' | 'deny';
  readonly timestamp: number;
  readonly triggeredInLiveFlow?: boolean;
}

export interface WaveRollbackInput {
  readonly sessionId?: string;
  readonly turnId?: string;
  readonly projectKey?: string;
  readonly projectName: string;
  readonly scope?: 'global' | 'project';
  readonly waveId?: string;
  readonly title?: string;
  readonly userReason?: string;
  readonly rollbackReason?: string;
  readonly reason?: string;
  readonly failureContext?: string;
  readonly riskTags?: readonly string[];
  readonly conflictFiles?: readonly string[];
  readonly command?: string;
  readonly timestamp: number;
  readonly triggeredInLiveFlow?: boolean;
}

export interface EnvTrapInput {
  readonly sessionId?: string;
  readonly turnId?: string;
  readonly projectKey?: string;
  readonly projectName: string;
  readonly scope?: 'global' | 'project';
  readonly failedCommand: string;
  readonly errorSignature: string;
  readonly fixCommand?: string;
  readonly fixKind?: 'source_edit' | 'env_or_config' | 'command_flag' | 'unknown';
  readonly fixSummary?: string;
  readonly changedFiles?: readonly string[];
  readonly timestamp: number;
}

export interface L1ViolationInput {
  readonly sessionId?: string;
  readonly turnId?: string;
  readonly projectKey?: string;
  readonly projectName: string;
  readonly scope?: 'global' | 'project';
  readonly violatedAssetId: string;
  readonly violatedAssetTitle: string;
  readonly violatedRuleText: string;
  readonly command?: string;
  readonly filePath?: string;
  readonly violationSummary: string;
  readonly timestamp: number;
  readonly triggeredInLiveFlow?: boolean;
}

export interface SemanticCorrectionInput {
  readonly sessionId?: string;
  readonly turnId?: string;
  readonly projectKey?: string;
  readonly projectName: string;
  readonly scope?: 'global' | 'project';
  readonly fingerprint?: string;
  readonly userText: string;
  readonly assistantContext?: string;
  readonly preExistingVerdict?: SemanticVerdictInput;
  readonly distinctSessions?: number;
  readonly totalOccurrences?: number;
  readonly timestamp: number;
  readonly evidence?: readonly EvidenceAnchor[];
  readonly triggeredInLiveFlow?: boolean;
}

export interface LegacyPendingCandidateInput extends SignalAtom {
  readonly migratedFromLegacy?: boolean;
}

export interface DistillationPipelineInput {
  readonly nowMs: number;
  readonly policy?: Partial<DistillPolicyConfig>;
  readonly previousEngineVersion?: number;
  readonly hasLlmConfigured?: boolean;
  readonly coreProjectKeys?: readonly string[] | ReadonlySet<string>;
  readonly dismissedMemories?: readonly DismissedNegativeMemory[];
  readonly existingRuleDocs?: readonly (ExistingRuleDocument | string)[];
  readonly historyCommands?: readonly HistoricalCommandSample[];
  readonly shadowWindowDays?: number;
  readonly activeAssets?: readonly LegacyActiveAssetInput[];
  readonly approvalRejections?: readonly ApprovalRejectInput[];
  readonly waveRollbacks?: readonly WaveRollbackInput[];
  readonly envTrapInputs?: readonly EnvTrapInput[];
  readonly l1Violations?: readonly L1ViolationInput[];
  readonly semanticCorrections?: readonly SemanticCorrectionInput[];
  readonly prebuiltAtoms?: readonly SignalAtom[];
  readonly legacyPendingCandidates?: readonly LegacyPendingCandidateInput[];
}

export interface DistillationPipelineResult {
  readonly policy: DistillPolicyConfig;
  readonly candidates: readonly DistilledCandidate[];
  readonly rejected: readonly RejectedAtomRecord[];
  readonly legacyAuditFindings: readonly LegacyAssetAuditFinding[];
  readonly migrationNotice?: UpgradeMigrationNotice;
  readonly livePrompts: readonly LiveDistillPrompt[];
  readonly pendingSemanticBatch: readonly SignalAtom[];
}

export type DistilledRuleObservabilityStatus =
  | 'effective'
  | 'observing'
  | 'noisy'
  | 'violated'
  | 'unnecessary';

export type DistilledRuleKind = 'hard_guard' | 'soft_rule' | 'script';

export type DistilledRuleRecommendation =
  | 'keep'
  | 'narrow'
  | 'upgrade_to_l3'
  | 'downgrade_to_l1'
  | 'disable';

export interface DistilledActiveRuleItem {
  readonly assetId: string;
  readonly title: string;
  readonly ruleKind: DistilledRuleKind;
  readonly level: 'L3_HOOK' | 'L1_RULE' | 'L2_SKILL';
  readonly scope: 'global' | 'project';
  readonly projectName: string;
  readonly projectKey?: string;
  readonly originProjectKey?: string;
  readonly skillSlug?: string;
  readonly fileScopes?: readonly string[];
  readonly deliveryGateEnabled?: boolean;
  readonly deliveryGateEligible?: boolean;
  readonly bypassCount?: number;
  readonly gateBlockCount?: number;
  readonly adoptedAt: number;
  readonly activeDays: number;
  readonly targetPaths: readonly string[];
  readonly ruleIds: readonly string[];
  readonly contentPreview: string;
  readonly pattern?: string;
  readonly guardAction?: 'deny' | 'confirm' | 'warn';
  readonly status: DistilledRuleObservabilityStatus;
  readonly statusLabel: string;
  readonly verdictReason: string;
  readonly recommendation: DistilledRuleRecommendation;
  readonly recommendationLabel: string;
  readonly totalHits: number;
  readonly denyCount: number;
  readonly confirmCount: number;
  readonly overrideAllowCount: number;
  readonly warnCount: number;
  readonly precisionRate?: number;
  readonly beforeRecurrenceCount?: number;
  readonly afterRecurrenceCount?: number;
  readonly violationCount: number;
  readonly handbookReadCount: number;
  readonly fileHintCount?: number;
  readonly observedSessions: number;
  readonly lastHitAt?: number;
}

export type DistilledAuditOutcome =
  | 'blocked'
  | 'confirmed'
  | 'override_allow'
  | 'warned'
  | 'rule_read'
  | 'rule_violated'
  | 'skill_bypass';

export interface DistilledRuleAuditRecord {
  readonly id: string;
  readonly ts: number;
  readonly assetId?: string;
  readonly ruleId?: string;
  readonly ruleTitle: string;
  readonly ruleKind: DistilledRuleKind;
  readonly outcome: DistilledAuditOutcome;
  readonly agentType: string;
  readonly projectName: string;
  readonly toolName?: string;
  readonly target?: string;
  readonly detail?: string;
}

export interface DistilledObservabilitySummary {
  readonly totalActive: number;
  readonly hitRuleCount: number;
  readonly effectiveCount: number;
  readonly attentionCount: number;
  readonly unnecessaryCount: number;
  readonly totalAuditEvents30d: number;
}

export interface DistilledObservabilitySnapshot {
  readonly generatedAt: number;
  readonly summary: DistilledObservabilitySummary;
  readonly activeRules: readonly DistilledActiveRuleItem[];
  readonly auditRecords: readonly DistilledRuleAuditRecord[];
}
