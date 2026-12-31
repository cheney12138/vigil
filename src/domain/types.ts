// ============================================================================
// Layer 1: Immutable Atomic Facts (Append-only, 100% deterministic)
// ============================================================================

import type { AutoCompactReceipt } from './context-policy.js';
import type {
  ExecutionSurface,
  HeadlessSteeringMode,
  PendingHeadlessSteeringSummary,
  WaveSteeringCapabilities,
} from './headless-control.js';
import type {
  AtomDetectorId,
  DistilledObservabilitySnapshot,
  DistillPolicyConfig,
  GateDecisionStep,
  LegacyAssetAuditFinding,
  LiveDistillPrompt,
  RejectedAtomRecord,
  UpgradeMigrationNotice,
} from './distillation/types.js';

export type {
  ExecutionSurface,
  HeadlessGitGuardMatch,
  HeadlessSteeringMode,
  PendingHeadlessSteeringSummary,
  WaveSteeringCapabilities,
} from './headless-control.js';
export type {
  LocalHookAgentId,
  LocalHookConflictCode,
  LocalHookConflictInfo,
  LocalHookItem,
  LocalHookMutationAction,
  LocalHookMutationResult,
  LocalHookOriginKind,
  LocalHookRiskLevel,
  LocalHooksSnapshot,
  LocalHookStatus,
  LocalHooksSummary,
} from './local-hooks.js';

export type ActionCategory = 'inspect' | 'probe' | 'mutate' | 'verify' | 'other';

export type LifecycleState =
  | 'idle'
  | 'thinking'
  | 'executing_tool'
  | 'waiting_user'
  | 'compacting'
  | 'aborted'
  | 'stalled';

export interface FactBase {
  readonly id: string;
  readonly parentId: string | null;
  readonly ts: number;
}

export interface SessionMetaFact extends FactBase {
  readonly kind: 'session_meta';
  readonly sessionId: string;
  readonly cwd: string;
  readonly agentType: string;
  readonly parentSession?: string;
  readonly subagentType?: string;
}

export interface UserPromptFact extends FactBase {
  readonly kind: 'user_prompt';
  readonly text: string;
  /** Number of image attachments carried directly on this user prompt. */
  readonly imageCount?: number;
  /** Synthetic origin tag when emitted by Vigil automation (e.g. KV-cache keepalive). */
  readonly synthetic?: 'cache_keepalive';
}

export interface AssistantNoteFact extends FactBase {
  readonly kind: 'assistant_note';
  readonly text: string;
  readonly hasThinking: boolean;
  readonly stopReason?: string;
  readonly model?: string;
  readonly provider?: string;
  readonly errorMessage?: string;
  readonly thinkingLength?: number;
  readonly toolCallCount?: number;
  readonly outputTokens?: number;
  readonly totalTokens?: number;
  /** Uncached prompt tokens processed by the model for this step (`input_tokens + cache_creation_tokens`). */
  readonly uncachedInputTokens?: number;
  /** Prompt tokens served from provider KV/prompt cache (`cache_read_tokens` / `cached_input_tokens`). */
  readonly cacheReadTokens?: number;
  /** Prompt tokens written into provider KV/prompt cache (`cache_creation_input_tokens` / `cacheWrite`). */
  readonly cacheWriteTokens?: number;
  /** Explicit model context window reported by the host (e.g. Codex `model_context_window` or Pi `models.json`). */
  readonly modelContextWindow?: number;
  /** Explicit end-to-end LLM response duration in ms when measured directly by the adapter. */
  readonly responseDurationMs?: number;
  /** Whether `ts` marks the start or completion of the LLM step (defaults to `'end'`). */
  readonly timestampAnchor?: 'start' | 'end';
  /** True when the adapter did not capture assistant message content (e.g. privacy-redacted OTLP telemetry), so empty `text` must not be misclassified as an empty LLM response. */
  readonly contentRedacted?: boolean;
  /** Synthetic origin tag when emitted by Vigil automation (e.g. KV-cache keepalive). */
  readonly synthetic?: 'cache_keepalive';
}

export interface ActionStartedFact extends FactBase {
  readonly kind: 'action_started';
  readonly callId: string;
  readonly tool: string;
  readonly category: ActionCategory;
  readonly targetPath?: string;
  readonly readRange?: string;
  readonly command?: string;
  /** Pure 0-token edit stats extracted from edit/write/apply_edits payloads. */
  readonly addedLines?: number;
  readonly removedLines?: number;
  readonly changedSymbols?: readonly string[];
  /** Pure 0-token subagent metadata (e.g. Pi built-in `subagent` tool). */
  readonly subagentName?: string;
  readonly subagentTask?: string;
  readonly subagentId?: string;
  /** True when the tool call carries an explicit elevation/sandbox-bypass flag (e.g. `BypassSandbox: true`). */
  readonly requiresApprovalHint?: boolean;
  /** Concise human-readable tool summary from the tool call payload (e.g. `toolSummary`). */
  readonly toolSummary?: string;
}

export interface ActionFinishedFact extends FactBase {
  readonly kind: 'action_finished';
  readonly callId: string;
  readonly tool: string;
  readonly isError: boolean;
  readonly durationMs?: number;
  readonly errorSummary?: string;
  readonly errorFingerprint?: string;
  readonly diffLines?: number;
  /** True when the tool failed specifically due to sandbox/permission restrictions (without hard compile/syntax errors). */
  readonly sandboxBlocked?: boolean;
  /** Concise deterministic 1-line digest of verify/build/subagent output (0-Token). */
  readonly outputSummary?: string;
}

export type CompactionTriggerSource = 'manual' | 'harness_native' | 'vigil_auto';

export interface CompactionFact extends FactBase {
  readonly kind: 'compaction';
  readonly tokensBefore?: number;
  readonly tokensAfter?: number;
  readonly triggerSource?: CompactionTriggerSource;
  readonly thresholdTokens?: number;
  readonly durationMs?: number;
  readonly summarySnippet?: string;
}

export interface BranchSwitchedFact extends FactBase {
  readonly kind: 'branch_switched';
  readonly fromId: string;
  readonly summarySnippet?: string;
}

export type PlanStepStatus = 'pending' | 'in_progress' | 'done' | 'skipped' | 'failed';

export interface PlanStepItem {
  /** Optional stable task identifier from host checklist tools (e.g. Claude `TaskCreate`/`TaskUpdate`). */
  readonly id?: string;
  readonly title: string;
  readonly status: PlanStepStatus;
}

export interface PlanUpdatedFact extends FactBase {
  readonly kind: 'plan_updated';
  readonly steps: readonly PlanStepItem[];
  /** Optional parallel host task IDs aligned with `steps` (e.g. Claude `TaskCreate`/`TaskUpdate`). */
  readonly stepIds?: readonly string[];
  /** Optional host tool name that produced this checklist snapshot (e.g. `update_steps`, `TodoWrite`, `update_plan`). */
  readonly sourceTool?: string;
  /** Optional host task IDs explicitly deleted in this update (e.g. Claude `TaskUpdate(status='deleted')`). */
  readonly deletedStepIds?: readonly string[];
}

export type ChecklistRawStatus = PlanStepStatus | 'dropped';

export type ChecklistItemConfirmation = 'unconfirmed' | 'confirmed_done' | 'waived';

export type ChecklistDroppedReason =
  | 'removed_in_update'
  | 'task_deleted'
  | 'missing_in_followup_turn'
  | 'replaced_by_new_plan';

export interface ChecklistLedgerItem {
  readonly itemId: string;
  readonly title: string;
  readonly rawStatus: ChecklistRawStatus;
  readonly confirmation: ChecklistItemConfirmation;
  readonly droppedReason?: ChecklistDroppedReason;
  readonly sourceTool?: string;
  readonly firstSeenTurnIndex: number;
  readonly lastSeenTurnIndex: number;
  readonly firstSeenAt: number;
  readonly lastUpdatedAt: number;
  readonly waivedAt?: number;
  readonly waivedNote?: string;
  readonly citedFactId?: string;
}

export interface ChecklistLedgerState {
  readonly ledgerId: string;
  readonly items: readonly ChecklistLedgerItem[];
  readonly updatedAt: number;
  readonly lastPlanTurnIndex: number;
  readonly autoBlockCount: number;
  readonly lastBlockedUnresolvedHash?: string;
  readonly sourceTools: readonly string[];
  readonly citedFactIds: readonly string[];
}

export interface ChecklistCompletionAudit {
  readonly highWaterTotal: number;
  readonly resolvedCount: number;
  readonly unresolvedCount: number;
  readonly unfinishedCount: number;
  readonly failedCount: number;
  readonly unconfirmedSkippedCount: number;
  readonly droppedCount: number;
  readonly waivedCount: number;
  readonly autoBlockCount: number;
  readonly isGateViolated: boolean;
  readonly items: readonly ChecklistLedgerItem[];
  readonly summary: string;
  readonly followUpPrompt?: string;
  readonly traceId?: string;
}

export interface ChecklistSessionOverlay {
  readonly ledger?: ChecklistLedgerState;
  readonly traceId?: string;
}

export interface LifecycleFact extends FactBase {
  readonly kind: 'lifecycle';
  readonly state: LifecycleState;
  readonly detail?: string;
  /** Call IDs whose host approval gate is confirmed passed (e.g. AGY `GENERIC status=RUNNING` background task). */
  readonly approvedCallIds?: readonly string[];
}

export type FactEvent =
  | SessionMetaFact
  | UserPromptFact
  | AssistantNoteFact
  | ActionStartedFact
  | ActionFinishedFact
  | CompactionFact
  | BranchSwitchedFact
  | PlanUpdatedFact
  | LifecycleFact;

// ============================================================================
// Layer 2: Derived Deterministic State (Pure projection from FactEvent[])
// ============================================================================

export type EpisodePhase = 'exploring' | 'mutating' | 'verifying' | 'recovering';

export type EvidenceLevel =
  | 'runtime_probed'
  | 'verified_pass'
  | 'unverified_mutation'
  | 'failing_loop'
  | 'static_only';

export type HealthLevel = 'healthy' | 'watch' | 'alert';

export type RuleAlertCode =
  | 'unverified_mutation_streak'
  | 'error_loop'
  | 'file_churn'
  | 'scope_drift'
  | 'duplicate_read';

export interface RuleAlert {
  readonly id: string;
  readonly code: RuleAlertCode;
  readonly severity: 'watch' | 'alert';
  readonly episodeId: string;
  readonly title: string;
  readonly detail: string;
  readonly factIds: readonly string[];
  readonly metricValue: number;
  readonly threshold: number;
  readonly detectedAt: number;
  readonly resolved?: boolean;
  /** Optional traceable decision ledger ID linked to `immune_traces`. */
  readonly traceId?: string;
}

export interface Episode {
  readonly id: string;
  readonly turnIndex: number;
  readonly phase: EpisodePhase;
  readonly startedAt: number;
  readonly endedAt?: number;
  readonly factIds: readonly string[];
  readonly actionCount: number;
  readonly toolsUsed: Readonly<Record<string, number>>;
  readonly evidenceLevel: EvidenceLevel;
  readonly touchedFiles: readonly string[];
  readonly inspectedFiles: readonly string[];
  readonly fileLastMutatedAt?: Readonly<Record<string, number>>;
  readonly probeCount: number;
  readonly verifyPassCount: number;
  readonly verifyFailCount: number;
  readonly mutationCount: number;
  readonly ruleAlerts: readonly RuleAlert[];
}

export interface TurnMicroStep {
  readonly phase: EpisodePhase;
  readonly actionCount: number;
  readonly verifyPassCount: number;
  readonly verifyFailCount: number;
  readonly mutationCount: number;
  readonly probeCount: number;
}

export type TimelineStepKind = 'edit' | 'verify' | 'command' | 'subagent' | 'thinking' | 'alert';
export type TimelineStepStatus = 'running' | 'ok' | 'fail';

/** 具象关键执行节点（取代无信息的「探索 8 > 修改 12」彩虹计数条，0 Token）。 */
export interface TurnTimelineStep {
  readonly id: string;
  readonly ts: number;
  readonly kind: TimelineStepKind;
  readonly label: string;
  readonly detail?: string;
  readonly status: TimelineStepStatus;
  readonly count?: number;
  readonly durationMs?: number;
}

/** High-level file role surfaced over IPC to clients (macOS UI / CLI). */
export type FileChangeCategory = 'source' | 'config_high_impact' | 'data_or_doc';

/** What kind of verification expectation applies to mutated files in a delivery receipt. */
export type DeliveryVerificationScope = 'code' | 'config' | 'none';

/** 单文件 0-Token 代码级改动汇总（增删行数 + 触达的函数/类/结构体符号）。 */
export interface FileChangeSummary {
  readonly path: string;
  readonly addedLines: number;
  readonly removedLines: number;
  readonly symbols: readonly string[];
  readonly editCount: number;
  readonly lastMutatedAt?: number;
  /** True when this file or its line delta was reconciled from read-only Git worktree truth. */
  readonly fromGit?: boolean;
  /** Semantic file role computed by domain file-classifier (optional for wire compatibility). */
  readonly fileCategory?: FileChangeCategory;
}

/** 会话内置 subagent 活动（如 Pi 的 `subagent` 工具）。 */
export interface SubagentActivity {
  readonly id: string;
  readonly name: string;
  readonly taskSnippet: string;
  readonly status: 'running' | 'done' | 'fail';
  readonly startedAt: number;
  readonly endedAt?: number;
  readonly detail?: string;
}

export type TechStack = 'ts' | 'swift' | 'python' | 'go' | 'rust' | 'java';

export type DeliveryVerdict =
  | 'verified_pass'
  | 'unverified_mutation'
  | 'failing_exit'
  | 'read_only';

export interface DeliveryReceipt {
  readonly verdict: DeliveryVerdict;
  /** 1-line human Chinese QA summary, e.g. "改 3 文件 · Swift 测试 45/45 通过" or "改 2 文件 · 末次改动后未跑编译/测试" */
  readonly summary: string;
  /** Count of mutated non-exempt project source files */
  readonly mutatedSourceFiles: number;
  /** Populated ONLY for unverified_mutation / failing_exit: 0-token surgical follow-up prompt */
  readonly followUpPrompt?: string;
  /** Stacks mutated in this turn that lacked a matching passing verification after mutation. */
  readonly uncoveredStacks?: readonly TechStack[];
  /** Stacks verified by a passing command after the last mutation (for pure Git reconciliation). */
  readonly verifiedStacks?: readonly (TechStack | 'all')[];
  /** Raw verify commands that passed after the last mutation (used for declarative delivery contracts). */
  readonly passedVerifyCommands?: readonly string[];
  /** Timestamp of the latest passing verify command in this turn (when not superseded by a failure). */
  readonly lastVerifyPassTs?: number;
  /** Concise summary of the latest passing verify command (for orchestrator post-verification of workers). */
  readonly lastVerifyPassSummary?: string;
  /** True when codeChanges / mutatedSourceFiles were cross-checked against read-only Git worktree truth. */
  readonly gitReconciled?: boolean;
  /** Count of declarative repository policy violations (code redlines / missing delivery contracts). */
  readonly policyViolationCount?: number;
  /** True when the latest verification failed specifically due to sandbox/permission restrictions. */
  readonly sandboxBlocked?: boolean;
  /** Clipped command line of the sandbox-blocked verification command, when available. */
  readonly sandboxBlockedCommand?: string;
  /** Count of mutated non-code files (data/doc/runtime config outside default compile gate). */
  readonly mutatedNonCodeFiles?: number;
  /** Verification expectation of this wave's mutations: 'code', 'config', or 'none'. */
  readonly verificationScope?: DeliveryVerificationScope;
}

export type GuardrailCode =
  | 'error_loop'
  | 'stalled'
  | 'file_conflict'
  | 'policy_violation'
  | 'churn_while_failing'
  | 'explicit_scope_drift'
  | 'unverified_burst';

export interface PolicyViolationItem {
  readonly ruleId: string;
  readonly kind: 'code' | 'path' | 'contract';
  readonly severity: 'red' | 'amber';
  readonly filePath?: string;
  readonly line?: number;
  readonly reason: string;
  readonly fixPrompt: string;
  readonly assetId?: string;
}

export interface DeliveryContractGapItem {
  readonly contractId: string;
  readonly label: string;
  readonly missingPatterns: readonly string[];
  readonly matchedFiles: readonly string[];
  readonly verifyHint: string;
  readonly assetId?: string;
}

/** 0-Token historical solved trap recalled from SmartFlow SQLite trace.db (<2ms). */
export interface HistoricalTrapMatch {
  readonly fingerprint: string;
  readonly projectName: string;
  readonly solvedAt: number;
  readonly cmdPrefix: string;
  readonly errorSnippet: string;
  readonly fixSummary: string;
  readonly fixCommand?: string;
  readonly editedFiles?: readonly string[];
  readonly suggestionPrompt: string;
  readonly occurrenceCount: number;
}

/** Pure data input attaching a recalled historical trap to a workspace's latest wave. */
export interface WorkspaceHistoricalTrapInput {
  readonly waveId: string;
  readonly match: HistoricalTrapMatch;
}

/** Pure policy evaluation snapshot computed by the adapter for a workspace's latest wave. */
export interface WorkspacePolicyEvaluation {
  readonly waveId: string;
  readonly codeViolations: readonly PolicyViolationItem[];
  readonly contractGaps: readonly DeliveryContractGapItem[];
  readonly ruleCount: number;
  /** Project-relative paths explicitly exempted from the default compile gate via `deliveryContracts` (`mode: 'exempt' | 'syntax_only'`). */
  readonly contractExemptFiles?: readonly string[];
}

export interface FileConflictDetail {
  readonly filePath: string;
  readonly fileName: string;
  readonly sessionIds: readonly string[];
  readonly agentLabels: readonly string[];
}

export type StalledActionability = 'action_required' | 'wait_for_timeout';

export interface GuardrailAlert {
  readonly code: GuardrailCode;
  readonly severity: 'red' | 'amber';
  /** Only red guardrails may pop a 6s collapsed notch ribbon; amber stays quiet inside card + dot */
  readonly proactiveBanner: boolean;
  /** Concise human Chinese reason */
  readonly reason: string;
  /** Surgical 0-token steering prompt naming exact files/errors */
  readonly steeringPrompt: string;
  /** Optional host-aware next-step action hint shown on cards */
  readonly actionHint?: string;
  readonly commandKey?: string;
  readonly sessionId?: string;
  readonly pid?: number;
}

export type StopAttributionKind =
  | 'llm_empty_stop'
  | 'llm_thinking_only_stop'
  | 'llm_api_error'
  | 'llm_max_tokens'
  | 'user_aborted';

export type StopAttributionBlame = 'llm' | 'user';

export interface StopAttribution {
  readonly kind: StopAttributionKind;
  readonly blame: StopAttributionBlame;
  readonly severity: 'red' | 'amber';
  readonly label: string;
  readonly reason: string;
  readonly resumePrompt?: string;
  /** True when the stop was caused by a transient network/stream/upstream error suitable for automatic retry. */
  readonly retryable?: boolean;
  /** True when meaningful work (verified pass or irreversible command) already succeeded before a tail stream disconnect. */
  readonly completedBeforeStop?: boolean;
  /** Short command summary when an irreversible command succeeded before the tail disconnect, warning against blind retries. */
  readonly irreversibleCommand?: string;
  readonly model?: string;
  readonly provider?: string;
  readonly stopReason?: string;
  readonly outputTokens?: number;
  readonly totalTokens?: number;
  readonly errorMessage?: string;
}

export interface TurnTelemetry {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly llmCalls: number;
  readonly latestContextTokens?: number;
  readonly latestModel?: string;
  readonly modelContextWindow?: number;
}

export interface WaveBudgetAlert {
  readonly severity: 'amber' | 'red';
  readonly reason: string;
  readonly suggestion: string;
}

export interface WaveLiveTelemetry {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly llmCalls: number;
  readonly estimatedCostUsd?: number;
  readonly latestContextTokens?: number;
  readonly contextWindowTokens?: number;
  readonly contextFillRatio?: number;
  readonly model?: string;
  readonly budgetAlert?: WaveBudgetAlert;
}

export type SessionHygieneLevel = 'healthy' | 'watch' | 'rollover_recommended';

export type SessionHygieneReasonCode =
  | 'compaction_floor_high'
  | 'compaction_count_high'
  | 'context_fill_high'
  | 'cache_thrashing'
  | 'multimodal_bloat'
  | 'disk_footprint_bloat'
  | 'latency_degraded'
  | 'memory_drift_compounded'
  | 'multi_watch_compounded'
  | 'idle_cache_cold';

export interface SessionHygieneReason {
  readonly code: SessionHygieneReasonCode;
  readonly severity: 'watch' | 'alert';
  readonly label: string;
  readonly detail: string;
}

export type HygieneRecommendedAction = 'none' | 'compact' | 'new_session';
export type HygieneDecisionSeverity = 'none' | 'passive' | 'gentle' | 'advisory' | 'urgent';
export type HygieneSuppressedReason =
  | 'healthy'
  | 'running_silent'
  | 'below_threshold'
  | 'headless_surface'
  | 'snoozed_by_user'
  | 'false_positive_muted'
  | 'post_compaction_grace'
  | 'auto_compact_managed'
  | 'global_network_congestion'
  | 'cold_cache_disabled';

export interface SessionHygieneSurfaceFlags {
  readonly collapsedPill: boolean;
  readonly completionPeek: boolean;
  readonly runningCardStrip: boolean;
  readonly settledCardCallout: boolean;
}

export interface SessionHygieneEvidenceLine {
  readonly label: string;
  readonly current: string;
  readonly threshold: string;
  readonly triggered: boolean;
}

export interface SessionHygieneCopy {
  readonly badgeTitle: string;
  readonly cardTitle: string;
  readonly compactTitle: string;
  readonly explanation: string;
  readonly primaryActionTitle: string;
  readonly secondaryActionTitle?: string;
  readonly evidenceLines: readonly SessionHygieneEvidenceLine[];
}

export interface SessionHygieneDecision {
  readonly decisionVersion: 1;
  readonly recommendedAction: HygieneRecommendedAction;
  readonly severity: HygieneDecisionSeverity;
  readonly guidanceTier?: HygieneGuidanceTier;
  readonly primaryReasonCode?: SessionHygieneReasonCode;
  readonly suppressedReason?: HygieneSuppressedReason;
  readonly reclaimableTokens?: number;
  readonly effectiveWindowTokens?: number;
  readonly compactionRetentionRatio?: number;
  readonly surfaces: SessionHygieneSurfaceFlags;
  readonly copy: SessionHygieneCopy;
  readonly evidence: {
    readonly metrics: Readonly<Record<string, number>>;
    readonly thresholds: Readonly<Record<string, number>>;
  };
}

export interface SessionHygieneSuppressionInput {
  readonly mode: 'session' | 'false_positive' | 'cooldown';
  readonly suppressedAt: number;
  readonly suppressedAtTurn: number;
  readonly suppressedContextRatio?: number;
  readonly untilTurn?: number;
  readonly untilTs?: number;
  readonly compactionCountAtSuppression?: number;
  readonly completionPeekShownCount?: number;
}

/** Pure data snapshot produced by a read-only SessionFootprintProbePort adapter. */
export interface SessionDiskFootprint {
  /** Primary session transcript/DB file size in bytes (0 if unknown). */
  readonly sessionFileBytes: number;
  /** Associated session artifact/brain/subagent directory size in bytes. */
  readonly artifactDirBytes: number;
  /** Number of safe-to-trash ephemeral temp/scratch files belonging to this session. */
  readonly tempFileCount: number;
  /** Total bytes of those safe-to-trash ephemeral temp/scratch files. */
  readonly tempFileBytes: number;
  /** Total disk footprint in bytes. */
  readonly totalBytes: number;
  /** Primary directory or file path to reveal in Finder when inspecting session bloat. */
  readonly inspectPath?: string;
  /** Strictly allowlisted ephemeral temp/scratch paths safe for macOS Trash (never source code or active transcript). */
  readonly trashablePaths: readonly string[];
  /** Timestamp (ms) when this footprint was sampled. */
  readonly measuredAt: number;
}

/** Compact cache sample tail preserved across sliding-window ledger evictions. */
export interface ArchivedHygieneCacheSample {
  readonly ctx: number;
  readonly uncached: number;
  readonly cacheRead: number;
  readonly hitRatio: number;
}

/**
 * Immutable folded baseline capturing session-hygiene telemetry from evicted
 * prefix facts so bounded sliding-window evaluation matches an unbounded ledger.
 */
export interface ArchivedHygieneBaseline {
  readonly firstTs?: number;
  readonly lastTs?: number;
  readonly archivedTurnCount: number;
  readonly archivedCompactionCount: number;
  readonly lastCompactionTs?: number;
  readonly postCompactionFloorTokens?: number;
  readonly awaitingPostCompactionSample?: boolean;
  readonly latestContextTokens?: number;
  readonly latestModel?: string;
  readonly latestModelContextWindow?: number;
  readonly earlyLatencySamples: readonly number[];
  readonly recentLatencySamples?: readonly number[];
  readonly latencySampleCount?: number;
  readonly archivedTotalFacts: number;
  readonly archivedPreCompactionImageCount?: number;
  readonly activeWindowImageCount?: number;
  readonly awaitingCacheColdStart?: boolean;
  readonly lastCacheActivityTs?: number;
  readonly recentCacheSamples?: readonly ArchivedHygieneCacheSample[];
  readonly totalCacheSamplesCount?: number;
  readonly trailingCacheMissStreak?: number;
  readonly pendingToolCallIds?: readonly string[];
  readonly lastTurnAnchorTs?: number;
  readonly pendingStartAnchoredNote?: { readonly startTs: number; readonly out: number };
  readonly lastPreCompactionTokens?: number;
  readonly compactionRetentionRatio?: number;
  readonly turnCountAtLastCompaction?: number;
  readonly promptCount?: number;
  readonly lastStepContextTokens?: number;
  readonly lastLlmStepTs?: number;
  readonly prefixRetentionRatio?: number;
  readonly trailingPrefixMissStreak?: number;
  readonly hadPrefixThrashBeforeCompaction?: boolean;
  readonly hadPrefixThrashInWindow?: boolean;
  readonly activeWindowPromptImageCount?: number;
  readonly activeWindowImagePaths?: readonly string[];
  readonly confirmedImagePaths?: readonly string[];
  readonly pendingImageCalls?: readonly { readonly callId: string; readonly path: string }[];
  readonly explicitLatencySampleCount?: number;
  /** Session agent type observed on `session_meta` (e.g. `codex`, `claude-code`, `pi`). */
  readonly sessionAgentType?: string;
  /** Fact ID of an opening prompt kept in ledger[0] after already being folded. */
  readonly skipFactId?: string;
  /** Durable model-scoped indicator that at least one real KV-cache hit was observed. */
  readonly everSawCacheHit?: boolean;
  /** Model name associated with `everSawCacheHit` so model switches invalidate the flag cleanly. */
  readonly everSawCacheHitModel?: string;
}

/** Pure session-level longevity & bloat metrics derived from FactEvent[] (zero Node I/O). */
export interface SessionHygieneTelemetry {
  readonly compactionCount: number;
  readonly latestContextTokens?: number;
  readonly contextWindowTokens?: number;
  readonly contextFillRatio?: number;
  readonly postCompactionFloorTokens?: number;
  readonly postCompactionFloorRatio?: number;
  readonly lastPreCompactionTokens?: number;
  readonly compactionRetentionRatio?: number;
  readonly turnCountAtLastCompaction?: number;
  readonly lastStepContextTokens?: number;
  readonly prefixRetentionRatio?: number;
  readonly trailingPrefixMissStreak?: number;
  readonly hadPrefixThrashBeforeCompaction?: boolean;
  readonly explicitLatencySampleCount?: number;
  /** Median prompt-cache hit ratio over recent active-window steps (`cacheRead / (uncached + cacheRead)`). */
  readonly recentCacheHitRatio?: number;
  /** Cumulative uncached prefill tokens over recent consecutive active-window steps (excluding cold post-compaction / post-idle steps). */
  readonly recentUncachedTokens?: number;
  /** Number of recent consecutive active-window steps with low cache hit ratio (`< 0.35`) and `contextTokens >= 80_000`. */
  readonly cacheMissStreak?: number;
  /** Number of active-window images attached in prompts/reads since the latest real compaction. */
  readonly activeWindowImageCount?: number;
  readonly sessionAgeHours: number;
  readonly turnCount: number;
  readonly earlyMedianLatencyMs?: number;
  readonly recentMedianLatencyMs?: number;
  readonly latencyDegradationRatio?: number;
  readonly latencySampleCount: number;
  readonly hasMemoryDriftAlert: boolean;
  readonly model?: string;
  readonly provider?: string;
  readonly everSawCacheHit?: boolean;
  readonly lastCacheActivityTs?: number;
  /** Idle-window synthetic keepalive pings that hit cache (reset on next real user prompt). */
  readonly keepalivePingCount?: number;
  /** Cumulative tokens spent on synthetic keepalive pings in the current session window. */
  readonly keepaliveTokensSpent?: number;
  /** True when a synthetic keepalive returned `cacheReadTokens === 0` in the current idle window. */
  readonly keepaliveCircuitBroken?: boolean;
}

/** Deterministic 0-token Session Longevity & Bloat Hygiene report attached to WorkWave. */
export interface SessionHygieneReport {
  readonly sessionId: string;
  readonly level: SessionHygieneLevel;
  readonly headline: string;
  readonly summary: string;
  readonly reasons: readonly SessionHygieneReason[];
  readonly compactionCount: number;
  readonly latestContextTokens?: number;
  readonly contextWindowTokens?: number;
  readonly contextFillRatio?: number;
  readonly postCompactionFloorRatio?: number;
  readonly postCompactionFloorTokens?: number;
  readonly lastPreCompactionTokens?: number;
  readonly compactionRetentionRatio?: number;
  readonly prefixRetentionRatio?: number;
  readonly recentCacheHitRatio?: number;
  readonly recentUncachedTokens?: number;
  readonly activeWindowImageCount?: number;
  readonly sessionAgeHours: number;
  readonly turnCount: number;
  readonly latencyDegradationRatio?: number;
  readonly recentMedianLatencyMs?: number;
  readonly totalFootprintBytes?: number;
  readonly tempFileCount?: number;
  readonly tempFileBytes?: number;
  readonly inspectPath?: string;
  readonly trashablePaths?: readonly string[];
  readonly idleMinutes?: number;
  /** Optional traceable decision ledger ID linked to `immune_traces`. */
  readonly traceId?: string;
  /** Authoritative Single-Source-of-Truth causal decision contract. */
  readonly decision?: SessionHygieneDecision;
  /** Cross-agent KV-cache warmth & keepalive projection. */
  readonly cacheWarmth?: CacheWarmthProjection;
}

export type SilentRiskCode =
  | 'public_contract_change'
  | 'test_assertion_weakened'
  | 'error_or_check_suppressed'
  | 'config_or_guard_modified'
  | 'config_syntax_or_downgrade'
  | 'unverified_source_mutation'
  | 'hardcoded_secret_or_bypass'
  | 'placeholder_or_stub_added'
  | 'debug_leftover'
  | 'unsolicited_markdown_added'
  | 'instruction_bloat_edit';

export type SilentRiskSeverity = 'high' | 'medium';

export interface SilentRiskFinding {
  readonly code: SilentRiskCode;
  readonly severity: SilentRiskSeverity;
  readonly filePath: string;
  readonly line?: number;
  readonly label: string;
  readonly detail: string;
  readonly snippet?: string;
}

export type ExportedContractChangeKind =
  | 'symbol_removed'
  | 'required_param_added'
  | 'param_count_changed'
  | 'member_removed'
  | 'member_made_required';

/** Breaking exported symbol/signature change extracted via 0-LLM AST diff (M10.2). */
export interface ExportedContractChange {
  readonly filePath: string;
  readonly symbolName: string;
  readonly kind: ExportedContractChangeKind;
  /** Concise human-readable signature delta, e.g. `fetchUser(id) → fetchUser(id, opts)`. */
  readonly signatureDelta: string;
  readonly line?: number;
  readonly memberName?: string;
  readonly oldMinParams?: number;
  readonly newMinParams?: number;
  readonly oldMaxParams?: number;
  readonly newMaxParams?: number;
}

/** Consumer-side symbol import/call/member reference extracted via 0-LLM static scan (M10.2). */
export interface SymbolReferenceRecord {
  readonly filePath: string;
  readonly symbolName: string;
  readonly memberName?: string;
  readonly callArgCount?: number;
  readonly importSpecifier?: string;
  readonly line?: number;
}

/** Cross-worktree or cross-agent breaking interface contract conflict detail (M10.2, 0-Token). */
export interface ContractConflictDetail {
  readonly id: string;
  readonly producerFilePath: string;
  readonly producerFileName: string;
  readonly symbolName: string;
  readonly kind: ExportedContractChangeKind;
  readonly signatureDelta: string;
  readonly consumerFilePath: string;
  readonly consumerFileName: string;
  readonly consumerLine?: number;
  readonly siblingWorkspaceId?: string;
  readonly siblingWorkspaceName?: string;
  readonly siblingBranch?: string;
  readonly producerAgentLabel?: string;
  readonly consumerAgentLabel?: string;
  /** Ready-to-paste concise sync prompt for the consumer agent. */
  readonly syncPrompt: string;
}

/** Pure read-only unified diff payload for a single file mutated in the current wave. */
export interface WaveFileDiffInput {
  readonly filePath: string;
  readonly unifiedDiff: string;
  /** Optional bounded UTF-8 file content (<=128KB) for 0-Token JSON/YAML/XML syntax validation. */
  readonly afterContent?: string;
  /** Optional M10.1 AST-level test-tampering semantic findings pre-extracted by read-only adapter (0-LLM). */
  readonly semanticFindings?: readonly SilentRiskFinding[];
  /** True when the M10.1 test-file semantic analyzer completed without throwing for this file. */
  readonly semanticTestAudited?: boolean;
  /** Optional M10.2 breaking exported contract changes extracted from before/after AST. */
  readonly contractChanges?: readonly ExportedContractChange[];
  /** Optional M10.2 consumer symbol/call/member references extracted from current file AST. */
  readonly symbolReferences?: readonly SymbolReferenceRecord[];
}

/** Pure data snapshot injected by the read-only diff adapter for a workspace's latest wave. */
export interface WorkspaceSilentRiskInput {
  readonly waveId: string;
  readonly fileDiffs: readonly WaveFileDiffInput[];
}

/** Deterministic 0-token silent risk & 20/80 focus-review classification report. */
export interface SilentRiskReport {
  readonly findings: readonly SilentRiskFinding[];
  readonly highCount: number;
  readonly mediumCount: number;
  readonly focusReviewFiles: readonly string[];
  readonly summary: string;
}

export type WaveCheckpointStatus =
  | 'ready'
  | 'rolled_back'
  | 'undone'
  | 'unavailable';

export type WaveCheckpointBaselineQuality = 'pre_mutation' | 'post_mutation';

export interface WaveCheckpointInfo {
  readonly checkpointId: string;
  readonly waveId: string;
  readonly status: WaveCheckpointStatus;
  readonly capturedAt: number;
  readonly rollbackFileCount: number;
  readonly rollbackFiles: readonly string[];
  readonly canUndoRollback: boolean;
  readonly baselineQuality?: WaveCheckpointBaselineQuality;
  readonly lastActionAt?: number;
  readonly lastActionSummary?: string;
  readonly anchorCount?: number;
  readonly latestAnchorKind?: FlightAnchorKind;
  readonly latestAnchorLabel?: string;
}

export interface WorkspaceCheckpointInput {
  readonly waveId: string;
  readonly checkpoint: WaveCheckpointInfo;
}

export interface TurnProjection {
  readonly id: string;
  readonly turnIndex: number;
  readonly userPrompt: string;
  readonly startedAt: number;
  readonly endedAt?: number;
  readonly isRunning: boolean;
  readonly dominantPhase: EpisodePhase;
  readonly evidenceLevel: EvidenceLevel;
  readonly microSteps: readonly TurnMicroStep[];
  readonly episodeIds: readonly string[];
  readonly representativeEpisodeId: string;
  readonly actionCount: number;
  readonly mutationCount: number;
  readonly verifyPassCount: number;
  readonly verifyFailCount: number;
  readonly probeCount: number;
  readonly toolsUsed: Readonly<Record<string, number>>;
  readonly touchedFiles: readonly string[];
  readonly inspectedFiles: readonly string[];
  readonly fileLastMutatedAt?: Readonly<Record<string, number>>;
  readonly activeAlertCount: number;
  /** 纯确定性内容指纹（无 I/O），用于本地磁盘缓存键，避免相同内容重复调 LLM */
  readonly contentHash: string;
  /**
   * 本轮结束时 agent 给用户的最终中文回复，经 `summarizeAssistantNote()` 净化的交付摘要。
   * 0 Token（alerts_only）模式下单轮卡片的 summary 直接用它，绝不复读 userPrompt。
   */
  readonly assistantSummary?: string;
  /** Latest 0-token mid-turn progress broadcast from the agent (e.g. AGY PLANNER_RESPONSE content alongside tool_calls). */
  readonly liveProgressNote?: string;
  /** Latest 0-token checklist steps (e.g. from AGY `update_steps`). */
  readonly planSteps?: readonly PlanStepItem[];
  /** High-signal concrete timeline milestones (max ~6, 0-token). */
  readonly timeline?: readonly TurnTimelineStep[];
  /** Filtered project source code changes with +added/-removed lines and symbol names (0-token). */
  readonly codeChanges?: readonly FileChangeSummary[];
  /** In-session subagent runs (e.g. Pi `subagent` tool). */
  readonly subagents?: readonly SubagentActivity[];
  /** Timestamp when the currently executing step/subagent started (for live stuck timer). */
  readonly currentStepStartedAt?: number;
  /** Concise human label for the currently executing step/subagent. */
  readonly currentStepLabel?: string;
  /** Deterministic 3-second delivery QA receipt (0-Token, post-last-mutation strict verdict). */
  readonly deliveryReceipt?: DeliveryReceipt;
  /** Highest-priority active runtime guardrail while running (red/amber tiered). */
  readonly activeGuardrail?: GuardrailAlert;
  /** Deterministic 0-token attribution when a turn stops abnormally or silently. */
  readonly stopAttribution?: StopAttribution;
  /** Latest error message captured from an in-flight failed LLM response (cleared on subsequent activity). */
  readonly lastErrorMessage?: string;
  /** Pure 0-token live LLM token & context telemetry for this turn. */
  readonly telemetry?: TurnTelemetry;
  /** External local Git repository directories referenced by shell commands in this turn (`cd <abs>` / `git -C <abs>`). */
  readonly referencedRepos?: readonly {
    readonly repoDir: string;
    readonly hasWriteCommand: boolean;
  }[];
  /** Source/doc/asset basenames mentioned in shell commands targeting referenced repos (max 32). */
  readonly commandMentionedBasenames?: readonly string[];
}

export type SteeringDecision = 'observe' | 'intervene';

export interface SteeringGuidance {
  readonly decision: SteeringDecision;
  readonly headline: string;
  readonly detail: string;
  readonly recommendedAction: string;
  readonly steeringPrompt?: string;
  readonly relatedTurnId?: string;
  readonly relatedEpisodeId?: string;
  readonly alertCodes: readonly RuleAlertCode[];
}

export type L2TriggerReason = 'alert_review' | 'episode_closed' | 'manual_request';

export interface L2DiagnosisRequest {
  readonly sessionId: string;
  readonly userPrompt: string;
  readonly episode: Episode;
  readonly turn?: TurnProjection;
  readonly recentFacts: readonly FactEvent[];
  readonly alerts: readonly RuleAlert[];
  readonly reason: L2TriggerReason;
}

export interface SessionSummary {
  readonly totalTurns: number;
  readonly totalFacts: number;
  readonly totalActions: number;
  readonly totalMutations: number;
  readonly totalVerifies: number;
  readonly verifyPassCount: number;
  readonly verifyFailCount: number;
  readonly probeCount: number;
  readonly errorCount: number;
  readonly compactionCount: number;
  readonly uniqueTouchedFiles: readonly string[];
  readonly durationMs: number;
  readonly unverifiedMutationsRemaining: number;
}

// ============================================================================
// Layer 3: Probabilistic Semantic Annotations (Optional overlay, never mutates L1/L2)
// ============================================================================

export type SemanticVerdict =
  | 'grounded_progress'
  | 'speculative_guessing'
  | 'stuck_loop'
  | 'scope_drift'
  | 'uncertain';

export type AnnotationVerificationStatus =
  | 'pending'
  | 'accepted'
  | 'rejected_hallucination'
  | 'degraded_offline';

export interface SemanticAnnotation {
  readonly id: string;
  readonly targetEpisodeId: string;
  readonly targetTurnId?: string;
  readonly contentHash?: string;
  readonly cacheHit?: boolean;
  readonly verdict: SemanticVerdict;
  readonly confidence: 'high' | 'medium' | 'low';
  readonly citedFactIds: readonly string[];
  readonly verificationStatus: AnnotationVerificationStatus;
  readonly rejectionReason?: string;
  readonly stageTitle?: string;
  readonly whatChanged?: string;
  readonly decisionNote?: string;
  readonly oneLineSummary: string;
  readonly steeringPrompt?: string;
  readonly createdAt: number;
}

export type GitFileStatus = 'modified' | 'added' | 'deleted' | 'renamed' | 'untracked';

export interface GitFileDelta {
  readonly path: string;
  readonly status: GitFileStatus;
  readonly addedLines: number;
  readonly removedLines: number;
}

export interface WorkspaceGroundTruth {
  readonly cwd: string;
  readonly isGitRepo: boolean;
  readonly branch?: string;
  readonly headCommit?: string;
  readonly gitCommonDir?: string;
  readonly isWorktree?: boolean;
  readonly mainRepoRoot?: string;
  /** Checked-out local branch of `mainRepoRoot` when `isWorktree === true` (omitted when detached/unreadable). */
  readonly mainBranch?: string;
  /** True when the worktree lives under `.vigil-worktrees` or its branch starts with `vigil/`. */
  readonly isVigilManagedWorktree?: boolean;
  readonly modifiedFiles: readonly string[];
  readonly untrackedFiles: readonly string[];
  /** Per-file line deltas from `git diff --numstat` (+ capped line counts for untracked text files). */
  readonly fileDeltas?: readonly GitFileDelta[];
  readonly diffStatSummary?: string;
  readonly capturedAt: number;
}

/** Pure input pairing a workspace's latest Git snapshot with an optional turn/wave baseline. */
export interface WorkspaceGitInput {
  readonly latest: WorkspaceGroundTruth;
  readonly baseline?: WorkspaceGroundTruth;
  /** Wave/turn key that `baseline` belongs to; prevents applying baseline deltas to older waves. */
  readonly baselineWaveKey?: string;
}

/** Concise read-only Git workspace digest surfaced on WorkspaceSummary (0-Token). */
export interface WorkspaceGitSummary {
  readonly branch?: string;
  readonly dirtyFileCount: number;
  readonly untrackedCount: number;
  readonly totalAddedLines: number;
  readonly totalRemovedLines: number;
  readonly capturedAt: number;
}

export interface WorktreeMeta {
  readonly isWorktree: boolean;
  readonly mainRepoRoot: string;
  readonly branch?: string;
  readonly mainBranch?: string;
  readonly isVigilManaged?: boolean;
  readonly siblingWorkspaceIds: readonly string[];
}

export interface SiblingWorktreeOverlap {
  readonly filePath: string;
  readonly fileName: string;
  readonly siblingWorkspaceId: string;
  readonly siblingWorkspaceName: string;
  readonly siblingBranch?: string;
}

// ============================================================================
// Unified Projection & Discovery Models
// ============================================================================

export interface SessionProjection {
  readonly sessionId: string;
  readonly agentType: string;
  readonly cwd: string;
  readonly lifecycleState: LifecycleState;
  readonly health: HealthLevel;
  readonly currentTurnPrompt: string;
  readonly firstPrompt?: string;
  readonly episodes: readonly Episode[];
  readonly turns: readonly TurnProjection[];
  readonly alerts: readonly RuleAlert[];
  readonly steeringGuidance?: SteeringGuidance;
  readonly annotations: readonly SemanticAnnotation[];
  readonly summary: SessionSummary;
  readonly hygieneTelemetry?: SessionHygieneTelemetry;
  readonly checklistLedger?: ChecklistLedgerState;
  readonly pendingL2Triggers: readonly L2DiagnosisRequest[];
}

// ============================================================================
// High-Level Human View: WorkWave (Abstract Task Round) & Workspace Grouping
// ============================================================================

export type WorkWaveMode = 'single_turn' | 'parallel_wave';

export interface WaveWorkerSummary {
  readonly sessionId: string;
  /** Parent session ID when this worker was spawned by an orchestrator or nested subagent. */
  readonly parentSessionId?: string;
  readonly agentType: string;
  /** Session log/transcript absolute path when known (omitted when absent or `<memory>`). */
  readonly sourcePath?: string;
  /**
   * 主从协作波次里的角色：`orchestrator` = 派活的主控（Antigravity / Gemini 长会话），
   * `worker` = 被 hc 派发的短会话子任务。独立运行的会话保持 undefined。
   */
  readonly role?: 'orchestrator' | 'worker';
  readonly roleTitle: string;
  readonly promptSnippet: string;
  readonly liveState: LifecycleState;
  readonly isRunning: boolean;
  readonly health: HealthLevel;
  readonly evidenceLevel: EvidenceLevel;
  readonly turnId?: string;
  readonly representativeEpisodeId?: string;
  readonly stageTitle?: string;
  readonly whatChanged?: string;
  readonly decisionNote?: string;
  readonly cacheHit?: boolean;
  readonly startedAt: number;
  readonly endedAt?: number;
  readonly actionCount: number;
  readonly mutationCount: number;
  readonly verifyPassCount: number;
  readonly verifyFailCount: number;
  readonly microSteps: readonly TurnMicroStep[];
  readonly touchedFiles: readonly string[];
  readonly inspectedFiles: readonly string[];
  readonly fileLastMutatedAt?: Readonly<Record<string, number>>;
  readonly steeringGuidance?: SteeringGuidance;
  readonly externalTask?: ExternalTaskContext;
  readonly stalledDetail?: string;
  readonly stalledActionability?: StalledActionability;
}

export interface WorkWave {
  readonly id: string;
  readonly mode: WorkWaveMode;
  readonly title: string;
  readonly summary: string;
  readonly decisionNote?: string;
  readonly userPrompt: string;
  readonly agentTypes: readonly string[];
  readonly startedAt: number;
  readonly endedAt?: number;
  readonly isRunning: boolean;
  readonly runningWorkerCount: number;
  readonly totalWorkerCount: number;
  readonly health: HealthLevel;
  readonly evidenceLevel: EvidenceLevel;
  readonly actionCount: number;
  readonly mutationCount: number;
  readonly verifyPassCount: number;
  readonly verifyFailCount: number;
  readonly touchedFiles: readonly string[];
  readonly inspectedFiles: readonly string[];
  /** Distinct normalized external repository roots referenced by this wave's turns or verify commands. */
  readonly referencedRepoRoots?: readonly string[];
  /** Primary session/turn metadata for single-turn cards & manual re-diagnose */
  readonly primarySessionId: string;
  readonly primarySourcePath?: string;
  readonly primaryTurnId?: string;
  readonly turnNumber?: number;
  /**
   * 主从协作波次的主控 agent 类型（如 `antigravity`）。
   * 外层工作区 / 封面据此优先展示主控品牌，文件夹内部再看每个子任务。
   */
  readonly orchestratorAgentType?: string;
  readonly dominantPhase: EpisodePhase;
  readonly microSteps: readonly TurnMicroStep[];
  readonly cacheHit?: boolean;
  /** Populated for parallel_wave (and 1-element optional detail for single_turn) */
  readonly workers: readonly WaveWorkerSummary[];
  readonly steeringGuidance?: SteeringGuidance;
  /**
   * 本波次是否已有可用的 AI 叙事（accepted 的 `stageTitle` / `whatChanged`）。
   * false 时卡片标题/摘要来自确定性事实摘要，前端按钮应显示「AI 解读」而不是「重新解读」。
   */
  readonly hasAiNarrative?: boolean;
  /** High-signal concrete milestone timeline (replaces rainbow micro-step counts). */
  readonly timeline?: readonly TurnTimelineStep[];
  /** Merged 0-token symbol-level code change summary (project source files only). */
  readonly codeChanges?: readonly FileChangeSummary[];
  /** In-session subagent activities (e.g. Pi `subagent` tool). */
  readonly subagents?: readonly SubagentActivity[];
  /** Currently running step start time & label (for live stuck/elapsed timer). */
  readonly currentStepStartedAt?: number;
  readonly currentStepLabel?: string;
  /** Concise 1-line proactive alert reason when stuck, looping, or waiting for user. */
  readonly activeAlertBanner?: string;
  /** Latest 0-token mid-turn progress broadcast from the agent (e.g. AGY PLANNER_RESPONSE content alongside tool_calls). */
  readonly liveProgressNote?: string;
  /** Latest 0-token checklist steps (e.g. from AGY `update_steps`). */
  readonly planSteps?: readonly PlanStepItem[];
  /** Cross-turn high-water checklist completion audit & per-item waive/dropped tracking (0-Token). */
  readonly checklistAudit?: ChecklistCompletionAudit;
  /** Deterministic 3-second delivery QA receipt (0-Token, post-last-mutation strict verdict). */
  readonly deliveryReceipt?: DeliveryReceipt;
  /** Highest-priority active runtime guardrail while running (red/amber tiered). */
  readonly activeGuardrail?: GuardrailAlert;
  /** Active cross-agent concurrent file mutation conflicts involving this wave (0-Token). */
  readonly fileConflicts?: readonly FileConflictDetail[];
  /** Ready-to-paste 0-Token Markdown delivery/PR handoff summary (finished waves with code changes). */
  readonly handoffSummary?: string;
  /** Declarative repository policy violations detected on this wave's mutated files (0-Token). */
  readonly policyViolations?: readonly PolicyViolationItem[];
  /** Historical solved trap recalled from SmartFlow trace.db when this wave hits a matching error (0-Token). */
  readonly historicalTrap?: HistoricalTrapMatch;
  /** Deterministic 0-token attribution when this wave stopped abnormally or silently. */
  readonly stopAttribution?: StopAttribution;
  /** Pure 0-token live cost, token, context fill ratio, and budget guardrail telemetry. */
  readonly liveTelemetry?: WaveLiveTelemetry;
  /** Pure 0-token session longevity, compaction floor, disk bloat & latency hygiene report. */
  readonly sessionHygiene?: SessionHygieneReport;
  /** Pure 0-token completion receipt emitted when Vigil or native host compacted context. */
  readonly autoCompactReceipt?: AutoCompactReceipt;
  /** Pure 0-token silent diff risk radar & 20/80 focus-review bucket report. */
  readonly silentRisk?: SilentRiskReport;
  readonly checkpoint?: WaveCheckpointInfo;
  readonly externalTask?: ExternalTaskContext;
  readonly executionSurface?: ExecutionSurface;
  readonly pendingHeadlessSteering?: PendingHeadlessSteeringSummary;
  readonly steeringCapabilities?: WaveSteeringCapabilities;
  readonly worktreeMeta?: WorktreeMeta;
  readonly siblingWorktreeOverlaps?: readonly SiblingWorktreeOverlap[];
  /** Cross-worktree or cross-agent breaking exported interface contract conflicts (M10.2, 0-Token). */
  readonly contractConflicts?: readonly ContractConflictDetail[];
  /** Multi-agent causal execution tree, critical-path attribution & cross-agent verification (M6, 0-Token). */
  readonly topology?: AgentTopologyTree;
}

export type ExternalTaskTriggerKind = 'ownership' | 'comment' | 'wakeup' | 'run';

export type ExternalTaskOwnership = 'mine' | 'others' | 'unknown';

export interface ExternalTaskNode {
  readonly id: string;
  readonly identifier: string;
  readonly title: string;
  readonly status?: string;
  readonly statusCategory?: string;
  readonly parentIssueId?: string;
  readonly assignee?: string;
  readonly ownership?: ExternalTaskOwnership;
  readonly ownerUserId?: string;
  readonly ownerName?: string;
  readonly depth: number;
}

export interface ExternalTaskContext {
  /** 外部任务平台标识，如 'linear' | 'github' | 'jira' | 'cron'。 */
  readonly provider?: string;
  /** 人类可读的平台展示名，如 'Linear' | 'GitHub' | 'Jira'。 */
  readonly providerLabel?: string;
  readonly workspaceId?: string;
  readonly workspaceSlug?: string;
  readonly taskShortId?: string;
  readonly issueId: string;
  readonly identifier?: string;
  readonly title?: string;
  readonly status?: string;
  readonly statusCategory?: string;
  readonly assignee?: string;
  readonly ownership?: ExternalTaskOwnership;
  readonly ownerUserId?: string;
  readonly ownerName?: string;
  readonly triggerKind?: ExternalTaskTriggerKind;
  readonly triggerSummary?: string;
  readonly targetRepo?: string;
  readonly issueUrl?: string;
  readonly rootIssueId?: string;
  readonly rootIdentifier?: string;
  readonly rootTitle?: string;
  readonly rootIssueUrl?: string;
  readonly issueTree?: readonly ExternalTaskNode[];
}

export interface ExternalTaskWorkdirInfo {
  readonly provider: string;
  readonly providerLabel?: string;
  readonly workspaceId: string;
  readonly taskShortId: string;
  readonly subRepo?: string;
}

export interface ExternalTaskWorkspacePathRef {
  readonly provider: string;
  readonly workspaceId: string;
  readonly taskShortId: string;
}

export interface ExternalTaskPromptMeta {
  readonly provider: string;
  readonly providerLabel?: string;
  readonly issueId?: string;
  readonly identifier?: string;
  readonly triggerKind: ExternalTaskTriggerKind;
  readonly triggerSummary?: string;
}

export interface ExternalTaskProviderParser {
  readonly provider: string;
  readonly providerLabel: string;
  /** 若宿主 agentType 与 provider 同名，提供友好展示名（如 "Provider (Pi)"）。 */
  readonly agentTypeDisplayLabel?: string;
  /** workdir 无可读子仓名时的默认项目展示名（如 "外部任务工作区"）。 */
  readonly defaultWorkdirProjectName?: string;
  /** 该平台特有的占位/无意义路径段（小写）。 */
  readonly opaqueWorkdirSegments?: readonly string[];
  /** 提取目标仓库名时需要排除的平台保留路径段（小写）。 */
  readonly excludedRepoSegments?: readonly string[];
  parseWorkdirPath(cwd: string): ExternalTaskWorkdirInfo | undefined;
  extractWorkspaceRefFromText(text: string): ExternalTaskWorkspacePathRef | undefined;
  parsePromptMeta(rawPrompt: string): ExternalTaskPromptMeta | undefined;
  isHeadlessWorkdir?(cwd: string): boolean;
  matchesStructuredHeadlessPrompt?(prompt: string): boolean;
  isGenericPromptSummary?(summary: string): boolean;
}

export interface WorkspaceSummary {
  readonly id: string;
  readonly projectName: string;
  readonly cwd: string;
  readonly agentTypes: readonly string[];
  readonly primarySessionId: string;
  readonly isBusy: boolean;
  readonly activeWorkerCount: number;
  readonly totalSessionCount: number;
  readonly health: HealthLevel;
  readonly lastActivityAt: number;
  readonly headline: string;
  readonly waves: readonly WorkWave[];
  readonly steeringGuidance?: SteeringGuidance;
  /** Highest-priority active alert banner across this workspace's live waves. */
  readonly activeAlertBanner?: string;
  /** Active cross-agent file conflicts across running tasks/workers in this workspace. */
  readonly fileConflicts?: readonly FileConflictDetail[];
  /** 0-Token coordination steering prompt when active file conflicts exist. */
  readonly activeConflictPrompt?: string;
  /** Concise read-only Git worktree digest for Git repositories (0-Token). */
  readonly gitSummary?: WorkspaceGitSummary;
  readonly worktreeMeta?: WorktreeMeta;
  readonly siblingWorktreeOverlaps?: readonly SiblingWorktreeOverlap[];
  /** Cross-worktree or cross-agent breaking exported interface contract conflicts (M10.2, 0-Token). */
  readonly contractConflicts?: readonly ContractConflictDetail[];
  readonly externalTaskRequirement?: ExternalTaskContext;
  readonly ownership?: ExternalTaskOwnership;
  readonly ownerName?: string;
  readonly stalePiBeacon?: boolean;
}

export type NotchDotTone = 'idle' | 'active' | 'watch' | 'alert';

/**
 * Authoritative collapsed-notch & header-brand display state computed purely in
 * the domain kernel (Single Source of Truth). The macOS client MUST render this
 * directly instead of re-deriving busy/bouncing flags from raw sessions.
 */
export interface NotchPillState {
  /** Strictly === (activeTaskCount > 0). Finished/stalled ghosts NEVER bounce. */
  readonly isBouncing: boolean;
  /** Authoritative status dot tone for the collapsed notch. */
  readonly dotTone: NotchDotTone;
  /** Brand logo to display on collapsed notch & drawer header (e.g. 'antigravity' | 'pi'). */
  readonly brandAgentType: string;
  /** Total running tasks/workers across all workspaces (drives ×N badge when > 1 & header status). */
  readonly activeTaskCount: number;
  /** Workspace ID represented by the collapsed notch (first busy workspace, else alert, else first). */
  readonly focusWorkspaceId?: string;
  /** Total valid workspaces shown in header. */
  readonly workspaceCount: number;
}

export type CommandBudgetTier =
  | 'T0_instant'
  | 'T1_search'
  | 'T2_script_net'
  | 'T3_build_test'
  | 'T4_daemon_wait';

export type CommandHazardClass =
  | 'H0_clean'
  | 'H1_unbounded_scan'
  | 'H2_blocking_hang';

export type CommandAntiPatternCode =
  | 'broad_dir_unexcluded_scan'
  | 'unexcluded_recursive_grep'
  | 'pipe_head_full_scan'
  | 'curl_without_timeout'
  | 'missing_input_stdin_wait'
  | 'interactive_remote_cmd';

export interface CommandBaselineStats {
  readonly sampleCount: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly maxMs?: number;
  readonly dispersionRatio?: number;
  readonly isReliableForDisplay?: boolean;
}

export interface CommandSloEvaluation {
  /** Normalized command key (e.g. 'grep', 'git diff', 'script:fedo_prepare.py', 'python3:inline'). */
  readonly commandKey: string;
  readonly tier: CommandBudgetTier;
  /** True for intentional daemons / explicit long waits (never auto-marked stalled). */
  readonly exempt: boolean;
  readonly baseBudgetMs: number;
  readonly historicalP95Ms?: number;
  /** Only populated when an exact commandKey baseline (not coarse family fallback) matched; safe for UI 「平时 <Xs」 copy. */
  readonly exactBaselineP95Ms?: number;
  /** Final dynamic timeout threshold in milliseconds (初检观察窗或反模式压顶上限). */
  readonly effectiveTimeoutMs: number;
  /** Hard stall ceiling for slow network/orchestration commands while passive network wait is healthy. */
  readonly hardCeilingMs?: number;
  /** Human-readable command label for diagnosis copy (e.g. 'python3 fedo_prepare.py'). */
  readonly displayLabel?: string;
  /** Static hazard polarity separating runaway scans / blocking hangs from clean commands. */
  readonly hazardClass?: CommandHazardClass;
  /** Whether a running CPU verdict (1.5%~80%) may extend timeout 3x. Strictly false for H1_unbounded_scan. */
  readonly allowCpuRunningExtension?: boolean;
  /** Whether passive network sleep (ESTABLISHED TCP socket, CPU 0%) should stay in slow-observe state before hardCeilingMs. */
  readonly allowPassiveNetworkWait?: boolean;
  readonly antiPatterns: readonly CommandAntiPatternCode[];
  /** Optional concise Chinese attribution for why this command is expected to hang/run away. */
  readonly reasonSummary?: string;
  /** Targeted Chinese fix suggestion tailored to the detected anti-pattern. */
  readonly targetedFixHint?: string;
}

export type ProcessProbeVerdict =
  | 'waiting_io_or_input'
  | 'multi_core_active'
  | 'single_core_high_cpu'
  | 'cpu_spin_runaway'
  | 'active_build_tree'
  | 'running'
  | 'not_found';

export type ProcessBlockingKind =
  | 'stdin_or_tty'
  | 'stopped_or_zombie'
  | 'network_established'
  | 'network_syn_or_halfclose'
  | 'disk_or_sleep';

export type CommandLivenessSeverity =
  | 'healthy'
  | 'baseline_slow_info'
  | 'suspect_amber'
  | 'hard_stuck_red';

export type CommandStallSensitivity =
  | 'strict_deadlock_only'
  | 'balanced'
  | 'off';

export type CommandSloSuppressMode =
  | 'once'
  | 'snooze_24h'
  | 'whitelist_project'
  | 'clear';

export interface CommandSloOverrideEntry {
  readonly key: string;
  readonly projectKey: string;
  readonly commandKey: string;
  readonly mode: 'snooze_24h' | 'whitelist_project';
  readonly createdAt: number;
  readonly untilTs?: number;
}

export interface CommandSloConfigSnapshot {
  readonly sensitivity: CommandStallSensitivity;
  readonly overrides: readonly CommandSloOverrideEntry[];
}

export interface ProcessProbeSample {
  readonly sampledAt: number;
  readonly pid?: number;
  readonly cpuTimeMs?: number;
  readonly subtreeFingerprint?: string;
  readonly socketSignature?: string;
  readonly stdoutFileBytes?: number;
}

export interface ProcessProbeResult {
  readonly verdict: ProcessProbeVerdict;
  readonly pid?: number;
  readonly cpuPercent?: number;
  readonly state?: string;
  readonly detail?: string;
  /** Cumulative CPU time (utime + stime) in milliseconds across the matched process subtree (from `ps -o time=`). */
  readonly cpuTimeMs?: number;
  /** Delta of cumulative subtree CPU time since `previousSample` (ms). */
  readonly cpuTimeDeltaMs?: number;
  /** Deterministic fingerprint of live subtree PIDs/bins to detect child process progression (`pidChurn`). */
  readonly subtreeFingerprint?: string;
  /** True when the matched subtree spawned or rotated child processes compared to `previousSample`. */
  readonly pidChurn?: boolean;
  /** Deterministic fingerprint of active TCP sockets (endpoints & states) to detect multi-step RPC progression. */
  readonly socketSignature?: string;
  /** True when active TCP endpoints/FDs changed compared to `previousSample`. */
  readonly socketChurn?: boolean;
  /** Total byte size of stdout/stderr regular-file redirections when detectable via lsof. */
  readonly stdoutFileBytes?: number;
  /** Positive byte delta of stdout/stderr file redirections since `previousSample`. */
  readonly stdoutBytesDelta?: number;
  /** Root-cause classification when the process tree appears quiescent (`Δcputime == 0`). */
  readonly blockingKind?: ProcessBlockingKind;
  /** Whether OS `cwd` (via lsof) or `hostPid` lineage confirmed the matched process belongs to this session. */
  readonly cwdVerified?: boolean;
  /** Summed CPU percentage across the matched process subtree (can exceed 100% on multi-core workloads). */
  readonly totalSubtreeCpuPercent?: number;
  /** Count of active worker PIDs in the matched process subtree. */
  readonly activeWorkersCount?: number;
}

export interface StalledCommandDiagnosis {
  readonly commandKey: string;
  readonly tier: CommandBudgetTier;
  readonly elapsedMs: number;
  readonly expectedP95Ms?: number;
  readonly effectiveTimeoutMs: number;
  readonly antiPatterns: readonly CommandAntiPatternCode[];
  readonly probeVerdict?: ProcessProbeVerdict;
  readonly probeDetail?: string;
  /** 1-line human-readable Chinese diagnosis headline for card/banner display. */
  readonly diagnosisHeadline: string;
  /** Targeted post-Esc steering prompt tailored to the anti-pattern & probe verdict. */
  readonly steeringPrompt: string;
  /** Whether the stalled command requires user intervention or can wait for bounded tool timeout. */
  readonly actionability?: StalledActionability;
  /** Host-aware human-readable Chinese action hint for the stalled command. */
  readonly actionHint?: string;
  readonly severity?: CommandLivenessSeverity;
  readonly pid?: number;
  readonly projectScopedBaseline?: boolean;
}

export interface DiscoveredSession {
  readonly sessionId: string;
  readonly agentType: string;
  readonly sourcePath: string;
  readonly cwd: string;
  readonly modifiedAt: number;
  readonly sizeBytes: number;
  readonly estimatedTools?: number;
  readonly estimatedErrors?: number;
}

// ============================================================================
// SmartFlow Asset Promotion Workbench (Cold-Start & Incremental Candidates)
// ============================================================================

export type AssetCandidateTier = 'repo_rule' | 'feature_brief' | 'global_stage';

export type AssetExportKind = 'l1_rule' | 'feature_brief' | 'l2_skill' | 'l3_hook';

export type AssetCandidateSource = 'verdict_cluster' | 'mined_signal' | 'live_correction';

export type AssetWriteMode = 'append' | 'create';

export interface AssetEvidenceSnippet {
  readonly id: string;
  readonly timestamp: number;
  readonly quote: string;
  readonly contextNote?: string;
}

export interface AssetTargetOption {
  readonly id: string;
  readonly label: string;
  readonly exportKind: AssetExportKind;
  readonly targetPath: string;
  readonly displayTargetPath: string;
  readonly writeMode: AssetWriteMode;
  readonly draftContent: string;
  readonly previewDiff: string;
  readonly canWrite: boolean;
}

export type AssetShadowReplayConfidence = 'high' | 'medium' | 'noisy' | 'insufficient';

export interface AssetShadowReplaySummary {
  readonly windowDays: number;
  readonly scannedInvocations: number;
  readonly matchedFailureCount: number;
  readonly potentialFalsePositiveCount: number;
  readonly falsePositiveRate: number | null;
  readonly estimatedAvoidedTokens: number;
  readonly confidenceLevel: AssetShadowReplayConfidence;
  readonly headline: string;
  readonly sampleMatches?: readonly string[];
  readonly verified?: boolean;
  readonly sampleFalsePositives?: readonly string[];
  readonly overBroadWarning?: string;
}

export interface AssetCandidate {
  readonly id: string;
  readonly fingerprint: string;
  readonly rawSignalFingerprint?: string;
  readonly source: AssetCandidateSource;
  readonly tier: AssetCandidateTier;
  readonly exportKind: AssetExportKind;
  readonly scope: 'project' | 'global';
  readonly projectName: string;
  readonly projectKey?: string;
  readonly projectCwd?: string;
  readonly featureKey?: string;
  readonly categoryLabel: string;
  readonly title: string;
  readonly draftContent: string;
  readonly targetPath: string;
  readonly displayTargetPath: string;
  readonly writeMode: AssetWriteMode;
  readonly previewDiff: string;
  readonly canWrite: boolean;
  readonly targetOptions?: readonly AssetTargetOption[];
  readonly hitCount: number;
  readonly distinctSessionCount: number;
  readonly totalFollowupTokens: number;
  readonly confidence: number;
  readonly latestAt: number;
  readonly evidences: readonly AssetEvidenceSnippet[];
  readonly sourceDigest?: string;
  readonly aiReview?: AssetAiReview;
  readonly violatedAssetId?: string;
  readonly violationCount?: number;
  readonly shadowReplay?: AssetShadowReplaySummary;
  readonly detectorId?: AtomDetectorId;
  readonly detectorLabel?: string;
  readonly decisionTrace?: readonly GateDecisionStep[];
  readonly overBroadWarning?: string;
  readonly downgradedFromL3Reason?: string;
  readonly triggeredInLiveFlow?: boolean;
  readonly originModel?: string;
}

export interface DistillIdleBudgetStatus {
  readonly usedToday: number;
  readonly dailyLimit: number;
  readonly dateKey: string;
  readonly hasLlmConfigured: boolean;
  readonly pendingSemanticCount?: number;
  readonly lastRunModel?: string;
  readonly manualDefaultMigratedNotice?: boolean;
}

export interface AssetWorkbenchSnapshot {
  readonly candidates: readonly AssetCandidate[];
  readonly rejectedCandidates: readonly RejectedAtomRecord[];
  /** True total number of rejected atoms (even when `rejectedCandidates` is capped for wire size). */
  readonly totalRejectedCount?: number;
  readonly distillPolicy: DistillPolicyConfig;
  readonly migrationNotice?: UpgradeMigrationNotice;
  readonly legacyAuditFindings: readonly LegacyAssetAuditFinding[];
  readonly idleBudgetStatus: DistillIdleBudgetStatus;
  readonly livePrompts: readonly LiveDistillPrompt[];
  readonly unreadCandidateCount: number;
  readonly unreadCandidateIds?: readonly string[];
  readonly observability?: DistilledObservabilitySnapshot;
}

export type AssetReviewVerdict = 'promote' | 'narrow_scope' | 'redundant' | 'low_value';

export interface AssetReviewPreviewExample {
  readonly input: string;
  readonly outcome: 'block' | 'allow';
}

export interface AssetReviewProposal {
  readonly id: string;
  readonly label: string;
  readonly exportKind: AssetExportKind;
  readonly title: string;
  readonly draftContent: string;
  readonly targetOptionId?: string;
  readonly previewExamples?: readonly AssetReviewPreviewExample[];
}

export interface AssetReviewCoveredBy {
  readonly filePath: string;
  readonly excerpt: string;
}

export interface AssetAiReview {
  readonly candidateId: string;
  readonly sourceDigest: string;
  readonly modelId: string;
  readonly verdict: AssetReviewVerdict;
  readonly summary: string;
  readonly whyDistilled?: string;
  readonly applicability?: string;
  readonly adoptionAdvice?: string;
  readonly risks: readonly string[];
  readonly coveredBy?: AssetReviewCoveredBy;
  readonly proposals: readonly AssetReviewProposal[];
  readonly reviewedAt: number;
}

export type AssetDecisionAction = 'promote' | 'dismiss' | 'archive_covered';

export type AssetDismissReason = 'one_off' | 'too_broad' | 'low_value' | 'covered' | 'other';

export interface AssetOverrideDraft {
  readonly title?: string;
  readonly draftContent: string;
  readonly exportKind?: AssetExportKind;
  readonly origin: 'ai_proposal' | 'ai_refined' | 'user_edited';
}

export interface AssetDecisionRequest {
  readonly candidateId: string;
  readonly action: AssetDecisionAction;
  readonly targetOptionId?: string;
  readonly overrideDraft?: AssetOverrideDraft;
  readonly dismissReason?: AssetDismissReason;
}

export interface AssetDecisionResult {
  readonly candidateId: string;
  readonly action: AssetDecisionAction;
  readonly ok: boolean;
  readonly targetPath?: string;
  readonly message: string;
}

// ============================================================================
// Managed Agent Sources, Harness Playbooks & Managed Artifacts
// ============================================================================

export type ManagedAgentSourceId =
  | 'pi'
  | 'antigravity'
  | 'claude-code'
  | 'codex'
  | 'workbuddy'
  | 'dsh'
  | 'copilot';

export type HarnessPlaybookId =
  | 'checklist-anchoring'
  | 'disjoint-parallel-subagents'
  | 'small-task-fast-path'
  | 'targeted-verify-first';

export { DEFAULT_DINGTALK_STREAM_CONFIG } from './remote-notify.js';
export type {
  DingtalkStreamConfig,
  OutboundChannelDispatchResult,
  OutboundNotifyDispatchKind,
  OutboundNotifyEventKind,
  OutboundNotifyMessage,
  OutboundNotifySeverity,
  RemoteNotifyConfig,
  RemoteNotifyQuietHours,
  UserPresenceState,
} from './remote-notify.js';
export type { DingtalkCardAction } from './dingtalk-card-action.js';
export type * from './distillation/types.js';
export type * from './distillation/retrospective-types.js';
export type * from './managed-artifacts.js';
export type * from './context-policy.js';
export type * from './llm-config.js';
export type {
  ActivePeerMutation,
  AnalyzeApprovalInput,
  ApprovalAllowPattern,
  ApprovalAuditOutcome,
  ApprovalAuditRecord,
  ApprovalAuditSnapshot,
  ApprovalDecisionBrief,
  ApprovalDenyRuleSuggestion,
  ApprovalFileConflictHint,
  ApprovalReversibility,
  ApprovalRiskLevel,
  PersistedCodeRuleSummary,
  PersistedCommandGuardSummary,
  PersistedDeliveryContractSummary,
  PolicyRuleScope,
  SessionAlwaysAllowRuleSummary,
} from './approval-brief.js';

// ============================================================================
// Milestone 5 (Phase A): Trace-First Immune Ledger & Shadow Mode Contracts
// ============================================================================

export type ImmuneTraceCategory =
  | 'hygiene'
  | 'anomaly'
  | 'immune_shadow'
  | 'immune_active';

export type ImmuneTraceMode = 'alert' | 'shadow' | 'soft_block';

export type ImmuneRuleId =
  | 'shadow_loop_breaker'
  | 'shadow_unverified_stop'
  | 'shadow_evidence_tamper'
  | 'shadow_checklist_incomplete'
  | 'shadow_subagent_unverified_claim'
  | 'shadow_subagent_silent_stall'
  | 'shadow_code_redline_stop'
  | (string & {});

export type ImmuneCounterfactualStatus =
  | 'pending'
  | 'confirmed_waste'
  | 'self_recovered'
  | 'inconclusive';

export type ImmuneUserFeedback =
  | 'none'
  | 'helpful'
  | 'false_positive'
  | 'snoozed';

export type ImmuneMetricScalar = number | string | boolean;

export interface ImmuneTraceEvidence {
  readonly citedFactIds: readonly string[];
  readonly summary: string;
  readonly metrics?: Readonly<Record<string, ImmuneMetricScalar>>;
  readonly thresholds?: Readonly<Record<string, ImmuneMetricScalar>>;
  readonly guidanceTier?: HygieneGuidanceTier;
  readonly errorFingerprint?: string;
  readonly commandNormalized?: string;
  readonly affectedFiles?: readonly string[];
}

export interface ImmuneCounterfactualResult {
  readonly status: ImmuneCounterfactualStatus;
  readonly outcomeCode?: HygieneSessionOutcome;
  readonly evaluatedAt?: number;
  readonly extraFailureSteps?: number;
  readonly extraWastedMs?: number;
  readonly note?: string;
}

export interface ImmuneTraceRecord {
  readonly traceId: string;
  readonly timestamp: number;
  readonly sessionId: string;
  readonly waveId?: string;
  readonly agent: string;
  readonly projectKey?: string;
  readonly ruleId: ImmuneRuleId;
  readonly category: ImmuneTraceCategory;
  readonly mode: ImmuneTraceMode;
  readonly evidence: ImmuneTraceEvidence;
  readonly counterfactual: ImmuneCounterfactualResult;
  readonly userFeedback: ImmuneUserFeedback;
  readonly feedbackNote?: string;
  readonly feedbackAt?: number;
}

export interface ImmuneTraceQueryOptions {
  readonly ruleId?: string;
  readonly sessionId?: string;
  readonly category?: ImmuneTraceCategory;
  readonly status?: ImmuneCounterfactualStatus;
  readonly sinceMs?: number;
  readonly limit?: number;
}

export interface ImmuneRuleAuditStats {
  readonly ruleId: string;
  readonly category: ImmuneTraceCategory;
  readonly totalHits: number;
  readonly confirmedWaste: number;
  readonly selfRecovered: number;
  readonly inconclusive: number;
  readonly pending: number;
  readonly helpfulFeedback: number;
  readonly falsePositiveFeedback: number;
  readonly precisionRate: number | null;
  readonly falsePositiveRate: number | null;
  readonly readyForGraduation: boolean;
  readonly totalEstimatedSavedMs: number;
  readonly executionMode?: ImmuneRuleExecutionMode;
  readonly graduationGapReason?: string;
}

export interface ImmuneAuditSummarySnapshot {
  readonly generatedAt: number;
  readonly sinceMs?: number;
  readonly totalTraces: number;
  readonly rules: readonly ImmuneRuleAuditStats[];
  readonly activeModes?: ImmuneRuleModeMap;
}

// ============================================================================
// Multi-Agent Causal Topology & Cross-Agent Reconciliation (Milestone 6)
// ============================================================================

export type AgentTopologyNodeKind = 'orchestrator' | 'worker' | 'in_session_subagent';

export type AgentTopologyNodeStatus =
  | 'running'
  | 'stalled'
  | 'slow'
  | 'waiting_user'
  | 'done'
  | 'failed'
  | 'aborted';

export type SubagentReconciliationVerdict =
  | 'verified_pass'
  | 'unverified_claim'
  | 'failing_claim'
  | 'read_only'
  | 'in_progress'
  | 'unknown';

export interface SubagentReconciliationReport {
  readonly verdict: SubagentReconciliationVerdict;
  /** 1-line human Chinese reconciliation verdict. */
  readonly summary: string;
  readonly claimedCompleted: boolean;
  readonly mutatedSourceFiles: number;
  readonly uncoveredStacks?: readonly TechStack[];
  readonly verifyPassCount: number;
  readonly verifyFailCount: number;
  /** True when the orchestrator ran a matching passing verify after this child finished. */
  readonly verifiedByOrchestrator?: boolean;
  readonly citedFactIds?: readonly string[];
  /** Linked M5 Runtime Trace Ledger ID (populated by Daemon when shadow trace is recorded). */
  readonly traceId?: string;
}

export interface AgentTopologyNodeAttribution {
  readonly elapsedMs: number;
  readonly activeMs: number;
  readonly blockedMs: number;
  /** Share of wave total/critical duration in [0, 1]. */
  readonly durationShare: number;
  readonly totalTokens?: number;
  /** Share of wave total tokens in [0, 1]. */
  readonly tokenShare?: number;
  readonly estimatedCostUsd?: number;
  /** Share of wave estimated cost in [0, 1]. */
  readonly costShare?: number;
  /** Context window fill ratio in [0, 1]. */
  readonly contextFillRatio?: number;
  readonly isCriticalPath: boolean;
  readonly isBottleneck: boolean;
  readonly bottleneckReason?: string;
}

export interface AgentTopologyNode {
  /** Session ID for real child sessions, or `subagent:<id>` for in-session subagents. */
  readonly id: string;
  readonly parentId?: string;
  /** Tree depth: 0 for root, 1 for direct children, 2+ for nested subagents. */
  readonly depth: number;
  readonly kind: AgentTopologyNodeKind;
  readonly sessionId?: string;
  readonly agentType: string;
  readonly label: string;
  readonly taskSnippet?: string;
  readonly status: AgentTopologyNodeStatus;
  readonly phase: EpisodePhase;
  readonly health: HealthLevel;
  readonly startedAt: number;
  readonly endedAt?: number;
  readonly errorCount: number;
  readonly touchedFiles: readonly string[];
  readonly conflictingFiles?: readonly string[];
  readonly stalledDetail?: string;
  readonly attribution: AgentTopologyNodeAttribution;
  readonly reconciliation: SubagentReconciliationReport;
  /** Deterministic 0-token safe remediation prompt for problematic nodes (Decision 1A). */
  readonly remediationPrompt?: string;
}

export interface AgentTopologySummary {
  readonly totalNodes: number;
  readonly maxDepth: number;
  readonly runningNodes: number;
  readonly stalledNodes: number;
  /** Count of nodes with `unverified_claim` or `failing_claim`. */
  readonly discrepancyNodes: number;
  readonly criticalPathNodeIds: readonly string[];
  readonly criticalPathMs: number;
  readonly bottleneckNodeId?: string;
  readonly bottleneckSummary?: string;
}

export interface AgentTopologyTree {
  readonly waveId: string;
  readonly rootNodeId: string;
  /** Pre-order traversal (parent immediately precedes its subtree). */
  readonly nodes: readonly AgentTopologyNode[];
  readonly summary: AgentTopologySummary;
}

// ============================================================================
// Context & Skill Ablation Audit (Milestone 6.5)
// ============================================================================

export type ContextAssetKind = 'skill' | 'instruction_doc' | 'rule_file';

export type ContextAssetScope = 'global' | 'project';

export type ContextAblationVerdict =
  | 'active'
  | 'zombie_unused'
  | 'mechanical_candidate'
  | 'low_usage'
  | 'archived';

export type MechanicalGuardSuggestionKind =
  | 'command_guard'
  | 'code_rule'
  | 'delivery_contract';

export interface MechanicalRuleCandidate {
  readonly lineExcerpt: string;
  readonly suggestedGuardKind: MechanicalGuardSuggestionKind;
  readonly reason: string;
}

export interface DeadContextReference {
  readonly kind: 'file_path' | 'script_command';
  readonly rawText: string;
  readonly line: number;
  readonly reason: string;
}

export interface ContextAssetAuditItem {
  readonly id: string;
  readonly name: string;
  readonly path: string;
  readonly kind: ContextAssetKind;
  readonly scope: ContextAssetScope;
  readonly hostSource: string;
  readonly byteSize: number;
  readonly estimatedTokens: number;
  readonly alwaysInPrompt: boolean;
  readonly indexEstimatedTokens: number;
  readonly openCount30d: number;
  readonly lastOpenedAt?: number;
  readonly verdict: ContextAblationVerdict;
  readonly canArchive: boolean;
  readonly archivedAt?: number;
  readonly originalPath?: string;
  /** True when at least one host mount is a symlink (e.g. CC Switch `~/.cc-switch/skills/*`). */
  readonly isSymlink?: boolean;
  /** Total host mount points merged into this single canonical source (>= 1). */
  readonly mountCount?: number;
  /** All host mount paths merged into this canonical source (for display & audit). */
  readonly mountedPaths?: readonly string[];
  /** Underlying real source path when mounted via symlinks. */
  readonly canonicalSourcePath?: string;
  readonly mechanicalCandidates: readonly MechanicalRuleCandidate[];
  readonly deadReferences?: readonly DeadContextReference[];
  readonly recommendation: string;
}

export interface ContextAblationSnapshot {
  readonly scannedAt: number;
  readonly windowDays: number;
  readonly scannedSessionsCount: number;
  readonly totalAssets: number;
  readonly totalAlwaysInPromptTokens: number;
  readonly zombieCount: number;
  readonly zombieEstimatedTokens: number;
  readonly mechanicalCandidateCount: number;
  /** Number of unarchived files containing at least one mechanical rule candidate. */
  readonly mechanicalFileCount?: number;
  /** Total dead file/script references detected across unarchived project assets. */
  readonly deadRefCount?: number;
  readonly archivedCount: number;
  readonly items: readonly ContextAssetAuditItem[];
  readonly ablationPrompt: string;
}

export interface ContextAblationActionResult {
  readonly ok: boolean;
  readonly action: 'archive' | 'restore';
  readonly assetId: string;
  readonly archivePath?: string;
  readonly restoredPath?: string;
  readonly error?: string;
  readonly snapshot?: ContextAblationSnapshot;
}

// ============================================================================
// Session-Level Hygiene Watermark & Rollover Audit (Milestone 6.5)
// ============================================================================

export type HygieneGuidanceTier =
  | 'compact_recoverable'
  | 'rollover_recommended'
  | 'urgent_rollover';

export type HygieneSessionOutcome =
  | 'adopted_compacted'
  | 'adopted_rolled_over'
  | 'ignored_degraded'
  | 'ignored_recovered'
  | 'false_positive'
  | 'pending';

export interface SessionHygieneAuditEvent {
  readonly traceId: string;
  readonly timestamp: number;
  readonly tier: HygieneGuidanceTier;
  readonly primaryReason: string;
  readonly summary: string;
  readonly contextFillRatio?: number;
  readonly compactionCount?: number;
  readonly recentMedianLatencyMs?: number;
  readonly activeWindowImageCount?: number;
  readonly userFeedback: ImmuneUserFeedback;
  readonly counterfactualStatus: ImmuneCounterfactualStatus;
  readonly outcomeCode?: HygieneSessionOutcome;
  readonly extraWastedMs?: number;
  readonly note?: string;
}

export interface SessionHygieneAuditRow {
  readonly sessionId: string;
  readonly projectKey: string;
  readonly agent: string;
  readonly firstAlertAt: number;
  readonly lastAlertAt: number;
  readonly totalAlerts: number;
  readonly compactSuggestedCount: number;
  readonly rolloverSuggestedCount: number;
  readonly urgentRolloverCount: number;
  readonly latestTier: HygieneGuidanceTier;
  readonly outcome: HygieneSessionOutcome;
  readonly outcomeSummary: string;
  readonly peakContextFillRatio?: number;
  readonly peakLatencyMs?: number;
  readonly falsePositiveCount: number;
  readonly events: readonly SessionHygieneAuditEvent[];
}

export interface SessionHygieneAuditSnapshot {
  readonly generatedAt: number;
  readonly sinceDays: number;
  readonly totalSessions: number;
  readonly totalAlerts: number;
  readonly adoptedCount: number;
  readonly ignoredDegradedCount: number;
  readonly ignoredRecoveredCount: number;
  readonly falsePositiveCount: number;
  readonly adoptionRate: number | null;
  readonly falsePositiveRate: number | null;
  readonly sessions: readonly SessionHygieneAuditRow[];
}

// ============================================================================
// Multi-Anchor Flight Recorder & Immune Graduation (Milestone 7)
// ============================================================================

export type FlightAnchorKind =
  | 'wave_start'
  | 'pre_compact'
  | 'pre_subagent_merge'
  | 'pre_immune_action';

export interface FlightAnchorFactRange {
  readonly fromFactId?: string;
  readonly toFactId?: string;
  readonly factCount: number;
  readonly firstTimestamp?: number;
  readonly lastTimestamp?: number;
}

export interface FlightAnchorDiffSummary {
  readonly changedFileCount: number;
  readonly addedCount: number;
  readonly modifiedCount: number;
  readonly deletedCount: number;
  readonly sampleFiles: readonly string[];
}

export interface FlightAnchorTopologySummary {
  readonly totalNodes: number;
  readonly runningNodes: number;
  readonly blockedNodes: number;
  readonly activeNodeLabels: readonly string[];
}

export interface FlightAnchorEntry {
  readonly checkpointId: string;
  readonly waveId: string;
  readonly sessionId?: string;
  readonly anchorKind: FlightAnchorKind;
  readonly label: string;
  readonly capturedAt: number;
  readonly treeSha: string;
  readonly status: WaveCheckpointStatus;
  readonly noCodeDiff?: boolean;
  readonly canUndoRollback: boolean;
  readonly safetyCheckpointId?: string;
  readonly factRange?: FlightAnchorFactRange;
  readonly topologySummary?: FlightAnchorTopologySummary;
  readonly diffFromPrev?: FlightAnchorDiffSummary;
  readonly diffVsCurrent?: FlightAnchorDiffSummary;
}

export interface FlightTimelineSnapshot {
  readonly cwd: string;
  readonly repoRoot?: string;
  readonly waveId?: string;
  readonly sessionId?: string;
  readonly generatedAt: number;
  readonly totalAnchors: number;
  readonly anchors: readonly FlightAnchorEntry[];
  readonly latestRollbackAnchorId?: string;
}

export interface FlightAnchorDiffFile {
  readonly path: string;
  readonly changeKind: 'added' | 'modified' | 'deleted';
  readonly additions: number;
  readonly deletions: number;
  readonly patchPreview?: string;
}

export interface FlightAnchorDiffResult {
  readonly ok: boolean;
  readonly checkpointId: string;
  readonly compareTarget: 'working_tree' | 'previous_anchor';
  readonly totalChangedFiles: number;
  readonly files: readonly FlightAnchorDiffFile[];
  readonly truncated: boolean;
  readonly summary: string;
  readonly error?: string;
}

export type ImmuneRuleExecutionMode = 'shadow' | 'soft_block';

export type SteeringAutonomyMode = 'observe' | 'assist' | 'autopilot';

export type GraduatableImmuneRuleId =
  | 'shadow_loop_breaker'
  | 'shadow_unverified_stop'
  | 'shadow_evidence_tamper'
  | 'shadow_checklist_incomplete'
  | 'shadow_code_redline_stop';

export interface ImmuneRuleModeMap {
  readonly shadow_loop_breaker: ImmuneRuleExecutionMode;
  readonly shadow_unverified_stop: ImmuneRuleExecutionMode;
  readonly shadow_evidence_tamper: ImmuneRuleExecutionMode;
  readonly shadow_checklist_incomplete: ImmuneRuleExecutionMode;
  readonly shadow_code_redline_stop?: ImmuneRuleExecutionMode;
}

export type ImmuneSoftBlockAction = 'deny' | 'confirm' | 'stop_block';

export interface ImmuneSoftBlockDecision {
  readonly ruleId: GraduatableImmuneRuleId;
  readonly action: ImmuneSoftBlockAction;
  readonly reason: string;
  readonly feedbackPrompt: string;
  readonly traceId: string;
  readonly requiresSafetyCheckpoint: boolean;
  readonly safetyCheckpointId?: string;
  readonly affectedFiles?: readonly string[];
  readonly displayTarget?: string;
}

// ============================================================================
// Cross-Agent KV-Cache Warmth & Keepalive (Layer 2 pure contracts)
// ============================================================================

export type CacheWarmthState = 'hot' | 'cooling' | 'cold' | 'exempt';

export type CacheKeepaliveCapability = 'native_silent' | 'native_turn' | 'alert_only';

export type CacheKeepaliveStatus =
  | 'off'
  | 'armed'
  | 'pinging'
  | 'paused_guard'
  | 'exhausted'
  | 'alert_only';

export type CacheKeepaliveGuardReason =
  | 'disabled'
  | 'unsupported_agent'
  | 'sidecar_unavailable'
  | 'small_context'
  | 'no_cache_support'
  | 'cost_unprofitable'
  | 'long_ttl_exempt'
  | 'short_ttl_exempt'
  | 'subagent_exempt'
  | 'headless_exempt'
  | 'session_running'
  | 'pending_interaction'
  | 'already_cold'
  | 'max_pings_reached'
  | 'host_sleeping'
  | 'host_screen_locked'
  | 'host_low_power'
  | 'host_on_battery'
  | 'concurrency_cap'
  | 'session_paused';

export interface CacheKeepaliveConfig {
  readonly enabled: boolean;
  readonly minContextTokens: number;
  readonly maxPingsPerIdleWindow: number;
  readonly preExpiryLeadSec: number;
  readonly maxProfitableReadRatio: number;
  readonly pauseOnBattery: boolean;
  readonly allowLatencyPriorityModels?: boolean;
}

export interface HostPresenceState {
  readonly isSleeping: boolean;
  readonly isScreenLocked: boolean;
  readonly isLowPowerMode: boolean;
  readonly isOnBattery: boolean;
  readonly updatedAt?: number;
}

export interface CacheWarmthProjection {
  readonly state: CacheWarmthState;
  readonly cacheSupported: boolean;
  readonly ttlMs: number;
  readonly ttlSource: 'empirical' | 'model_profile' | 'default';
  readonly lastWarmTs?: number;
  readonly expiresAt?: number;
  readonly remainingMs?: number;
  readonly estimatedReadRatio?: number;
  readonly capability: CacheKeepaliveCapability;
  readonly keepaliveStatus: CacheKeepaliveStatus;
  readonly keepalivePingCount: number;
  readonly keepaliveMaxPings: number;
  readonly keepaliveTokensSpent?: number;
  readonly nextPingAt?: number;
  readonly guardReason?: CacheKeepaliveGuardReason;
}

export type CacheKeepaliveAuditOutcome =
  | 'hit'
  | 'dispatched'
  | 'miss_cold'
  | 'skipped'
  | 'failed';

export interface CacheKeepaliveAuditRecord {
  readonly id: string;
  readonly ts: number;
  readonly sessionId: string;
  readonly agentType: string;
  readonly projectName?: string;
  readonly model?: string;
  readonly provider?: string;
  readonly capability: CacheKeepaliveCapability;
  readonly outcome: CacheKeepaliveAuditOutcome;
  readonly contextTokens?: number;
  readonly cacheReadTokens?: number;
  readonly uncachedInputTokens?: number;
  readonly estimatedReadRatio?: number;
  readonly estimatedSavedTokens?: number;
  readonly pingIndex?: number;
  readonly maxPings?: number;
  readonly guardReason?: CacheKeepaliveGuardReason;
  readonly errorMessage?: string;
}

export interface CacheKeepaliveAuditSummary {
  readonly windowDays: number;
  readonly totalRecords: number;
  readonly warmedCount: number;
  readonly verifiedHitCount: number;
  readonly missColdCount: number;
  readonly skippedCount: number;
  readonly failedCount: number;
  readonly totalCacheReadTokens: number;
  readonly estimatedSavedTokens: number;
  readonly lastWarmedAt?: number;
  readonly skipReasonCounts: Readonly<Record<string, number>>;
}

export type CacheKeepaliveSidecarStatus =
  | 'running'
  | 'installed_inactive'
  | 'not_installed'
  | 'not_applicable';

export interface CacheKeepaliveAuditSnapshot {
  readonly windowDays: number;
  readonly generatedAt: number;
  readonly summary: CacheKeepaliveAuditSummary;
  readonly records: readonly CacheKeepaliveAuditRecord[];
  readonly agySidecarStatus?: CacheKeepaliveSidecarStatus;
  readonly agySidecarTargetDir?: string;
}
