import {
  DEFAULT_DINGTALK_STREAM_CONFIG,
  type ApprovalAllowPattern,
  type ApprovalAuditOutcome,
  type ApprovalAuditRecord,
  type ApprovalAuditSnapshot,
  type ApprovalDecisionBrief,
  type ApprovalDenyRuleSuggestion,
  type ApprovalRiskLevel,
  type ArtifactUninstallMode,
  type ArtifactUninstallResult,
  type AssetAiReview,
  type AssetCandidate,
  type AssetDecisionRequest,
  type AssetDecisionResult,
  type AssetDismissReason,
  type AssetExportKind,
  type AssetWorkbenchSnapshot,
  type AutoCompactAuditSnapshot,
  type AutoCompactCircuitReason,
  type AutoCompactCircuitState,
  type AutoCompactSkipReason,
  type CacheKeepaliveAuditSnapshot,
  type CommandLivenessSeverity,
  type CommandSloConfigSnapshot,
  type CommandSloOverrideEntry,
  type CommandSloSuppressMode,
  type CommandStallSensitivity,
  type CompactionTriggerSource,
  type ContextAblationActionResult,
  type ContextAblationSnapshot,
  type ContextCompactPresetId,
  type ContextPolicySnapshot,
  type DingtalkStreamConfig,
  type DistilledObservabilitySnapshot,
  type DistillIdleBudgetStatus,
  type DistillPolicyConfig,
  type ExternalTaskContext,
  type FactEvent,
  type FlightAnchorDiffResult,
  type FlightTimelineSnapshot,
  type HarnessPlaybookId,
  type HeadlessSteeringMode,
  type ImmuneAuditSummarySnapshot,
  type ImmuneRuleModeMap,
  type ImmuneTraceRecord,
  type ImmuneUserFeedback,
  type LegacyAssetAuditCode,
  type LegacyAssetAuditFinding,
  type LegacyMigrationResult,
  type LifecycleState,
  type LiveDistillPrompt,
  type LlmConfigSaveRequest,
  type LlmConfigSaveResult,
  type LlmConfigSnapshot,
  type LlmConfigTestRequest,
  type LlmConnectivityTestResult,
  type LocalHookMutationAction,
  type LocalHookMutationResult,
  type LocalHooksSnapshot,
  type ManagedAgentSourceId,
  type ManagedArtifactCategory,
  type ManagedArtifactsSnapshot,
  type NotchPillState,
  type OutboundChannelDispatchResult,
  type OutboundNotifyDispatchKind,
  type OutboundNotifyEventKind,
  type OutboundNotifyMessage,
  type OutboundNotifySeverity,
  type PersistedCodeRuleSummary,
  type PersistedCommandGuardSummary,
  type PersistedDeliveryContractSummary,
  type PlanStepItem,
  type PolicyRuleScope,
  type ProjectRetrospectiveSnapshot,
  type RejectedAtomRecord,
  type RemoteNotifyConfig,
  type RemoteNotifyQuietHours,
  type SessionAlwaysAllowRuleSummary,
  type SessionDiskFootprint,
  type SessionHygieneAuditSnapshot,
  type SessionHygieneSuppressionInput,
  type SessionProjection,
  type StalledCommandDiagnosis,
  type UpgradeMigrationNotice,
  type UserPresenceState,
  type WaveFileDiffInput,
  type WorkspaceSummary,
} from '../domain/types.js';

export { DEFAULT_DINGTALK_STREAM_CONFIG };
export type {
  CommandLivenessSeverity,
  CommandStallSensitivity,
  CommandSloSuppressMode,
  CommandSloOverrideEntry,
  CommandSloConfigSnapshot,
  DingtalkStreamConfig,
  UserPresenceState,
  OutboundNotifyDispatchKind,
  OutboundNotifyEventKind,
  OutboundNotifySeverity,
  RemoteNotifyQuietHours,
  RemoteNotifyConfig,
  OutboundNotifyMessage,
  OutboundChannelDispatchResult,
};
import type {
  RetrospectiveDecisionResult,
  RetrospectiveItemDecisionAction,
  WaveCheckpointRollbackResult,
} from './index.js';

// ============================================================================
// Live Beacon Events (from lightweight agent extensions, e.g. Pi beacon)
// ============================================================================

export interface TerminalRoutingHint {
  readonly termProgram?: string;
  readonly termBundleId?: string;
  readonly tty?: string;
  readonly tmuxPane?: string;
  readonly tmuxClientTty?: string;
  readonly itermSessionId?: string;
  readonly weztermPane?: string;
  readonly kittyWindowId?: string;
  readonly zellijPaneId?: string;
  readonly cmuxSurfaceId?: string;
  readonly hostPid?: number;
}

export type BeaconEventKind =
  | 'session_start'
  | 'user_prompt_submit'
  | 'tool_start'
  | 'tool_end'
  | 'plan_updated'
  | 'ui_prompt_start'
  | 'ui_prompt_end'
  | 'compact_start'
  | 'compact_end'
  | 'compact_skipped'
  | 'agent_settled'
  | 'session_end';

export interface BeaconCompactionPayload {
  readonly triggerSource: CompactionTriggerSource;
  readonly outcome: 'succeeded' | 'skipped' | 'failed' | 'circuit_broken';
  readonly skipReason?: AutoCompactSkipReason;
  readonly tokensBefore?: number;
  readonly tokensAfter?: number;
  readonly thresholdTokens?: number;
  readonly durationMs?: number;
  readonly timedOut?: boolean;
  readonly errorMessage?: string;
  readonly circuitState?: AutoCompactCircuitState;
  readonly circuitReason?: AutoCompactCircuitReason;
}

export interface BeaconEvent {
  readonly kind: BeaconEventKind;
  readonly agentType: string;
  readonly sessionId: string;
  readonly sessionPath?: string;
  readonly parentSessionId?: string;
  readonly subagentType?: string;
  readonly cwd?: string;
  readonly ts: number;
  readonly toolName?: string;
  readonly toolCallId?: string;
  readonly commandSnippet?: string;
  readonly targetPath?: string;
  readonly isError?: boolean;
  readonly errorMessage?: string;
  readonly stopReason?: string;
  readonly promptMessage?: string;
  readonly agentId?: string;
  readonly terminal?: TerminalRoutingHint;
  readonly planSteps?: readonly PlanStepItem[];
  readonly compaction?: BeaconCompactionPayload;
  readonly requiresSafetyCheckpoint?: boolean;
  readonly beaconVersion?: number;
  readonly beaconFingerprint?: string;
  /** Synthetic origin tag when emitted by Vigil automation (e.g. KV-cache keepalive). */
  readonly synthetic?: 'cache_keepalive';
}

// ============================================================================
// Live Session Snapshot (pushed to SwiftUI Notch Shell & CLI watch clients)
// ============================================================================

export interface ActiveToolStatus {
  readonly callId?: string;
  readonly toolName: string;
  readonly startedAt: number;
  readonly detail?: string;
  readonly requiresApprovalHint?: boolean;
  readonly toolSummary?: string;
}

export interface LiveSessionSnapshot {
  readonly sessionId: string;
  readonly agentType: string;
  readonly cwd: string;
  readonly projectName: string;
  readonly sourcePath?: string;
  readonly parentSessionId?: string;
  readonly subagentType?: string;
  readonly isActive: boolean;
  readonly lastActivityAt: number;
  readonly liveState: LifecycleState;
  /** Compact 1-line headline for collapsed notch pill (L2 stageTitle > L1 fallback). */
  readonly headline: string;
  readonly activeTool?: ActiveToolStatus;
  readonly waitingPrompt?: string;
  /** Structured 4-layer diagnosis when a slow/runaway/hung command crosses its dynamic SLO. */
  readonly stalledDiagnosis?: StalledCommandDiagnosis;
  readonly externalTask?: ExternalTaskContext;
  readonly terminal?: TerminalRoutingHint;
  readonly stalePiBeacon?: boolean;
  readonly projection: SessionProjection;
}

export type LlmCacheOutcome = 'local_hit' | 'remote_call' | 'degraded';

export interface LlmUsageRecord {
  readonly ts: number;
  readonly provider: string;
  readonly model: string;
  readonly sessionId: string;
  readonly targetId: string;
  readonly contentHash?: string;
  readonly reason: string;
  readonly outcome: LlmCacheOutcome;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly totalTokens: number;
  readonly promptCacheHitTokens: number;
  readonly latencyMs: number;
  readonly verified?: string;
}

export interface LlmUsageSummary {
  readonly model: string;
  readonly remoteCalls: number;
  readonly localCacheHits: number;
  readonly degradedCalls: number;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly totalTokens: number;
  readonly promptCacheHitTokens: number;
  readonly avgLatencyMs: number;
  readonly lastCallAt?: number;
  readonly ledgerPath?: string;
}

export interface LlmUsageCategoryBreakdown {
  readonly reason: string;
  readonly label: string;
  readonly triggerNote: string;
  readonly remoteCalls: number;
  readonly localCacheHits: number;
  readonly degradedCalls: number;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly totalTokens: number;
  readonly promptCacheHitTokens: number;
  readonly avgLatencyMs: number;
  readonly lastCallAt?: number;
}

export interface LlmUsageWindowStats {
  readonly remoteCalls: number;
  readonly localCacheHits: number;
  readonly degradedCalls: number;
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly totalTokens: number;
  readonly promptCacheHitTokens: number;
  readonly avgLatencyMs: number;
  readonly lastCallAt?: number;
  readonly byCategory: readonly LlmUsageCategoryBreakdown[];
}

export interface LlmUsageAuditSnapshot {
  readonly generatedAt: number;
  readonly ledgerPath?: string;
  readonly today: LlmUsageWindowStats;
  readonly last7Days: LlmUsageWindowStats;
  readonly allTime: LlmUsageWindowStats;
  readonly recentRecords: readonly LlmUsageRecord[];
}

// ============================================================================
// Interactive Confirmation & Q&A Bus (v0.9: Pi / AGY Hook <-> Daemon <-> Notch)
// ============================================================================

export type InteractionKind = 'permission' | 'question';

export type ApprovalOrigin = 'vigil_policy_hook' | 'host_native_prompt';

export type ApprovalTransport = 'protocol_hook' | 'ax_mirror' | 'background_hint';

export type InteractionPresentationMode =
  | 'policy_gate'
  | 'host_permission'
  | 'single_select'
  | 'multi_select'
  | 'plan_review'
  | 'open_host_only';

export type InteractionPolicyRuleSource =
  | 'dangerous_command'
  | 'git_push_release'
  | 'headless_git'
  | 'security_guard'
  | 'immune_guard'
  | 'skill_gate'
  | 'command_guard';

export type InteractionPolicyRuleOriginScope = 'global' | 'private_project' | 'repo';

export interface InteractionQuestionItem {
  readonly question: string;
  readonly options: readonly string[];
  readonly isMultiSelect: boolean;
}

export interface InteractionRequest {
  readonly requestId: string;
  readonly kind: InteractionKind;
  readonly origin?: ApprovalOrigin;
  readonly transport?: ApprovalTransport;
  readonly presentationMode?: InteractionPresentationMode;
  readonly policyRuleLabel?: string;
  readonly policyRuleSource?: InteractionPolicyRuleSource;
  readonly policyRuleSources?: readonly string[];
  readonly policyRuleOriginScope?: InteractionPolicyRuleOriginScope;
  readonly matchedCommandSpans?: readonly { readonly start: number; readonly end: number }[];
  readonly prePushInlineMutation?: {
    readonly matched: boolean;
    readonly kind: string;
    readonly summary: string;
  };
  readonly agentType: string;
  readonly sessionId: string;
  readonly cwd: string;
  readonly projectName: string;
  readonly toolName: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly toolUseId?: string;
  readonly agentId?: string;
  readonly terminal?: TerminalRoutingHint;
  /** Populated when kind === 'permission'. */
  readonly command?: string;
  readonly reason?: string;
  readonly brief?: ApprovalDecisionBrief;
  readonly requiresSafetyCheckpoint?: boolean;
  /** 最近一次用户已放行的同类操作执行失败（如 git hook / 远端拒推）时附带的回执标题与原因。 */
  readonly previousFailureLabel?: string;
  readonly previousFailureReason?: string;
  /** Populated when kind === 'question'. */
  readonly questions?: readonly InteractionQuestionItem[];
}

export interface InteractionAnswer {
  readonly questionIndex: number;
  readonly selectedOptions: readonly string[];
  readonly customText?: string;
  readonly skipped?: boolean;
}

export type InteractionAction =
  | 'allow'
  | 'always_allow'
  | 'deny'
  | 'answer'
  | 'fallback_native';

export interface InteractionResponse {
  readonly requestId: string;
  readonly action: InteractionAction;
  readonly reason?: string;
  readonly answers?: readonly InteractionAnswer[];
  readonly persistDenyRule?: boolean;
  readonly denyRulePattern?: string;
  readonly diffFileCount?: number;
  readonly hasPrePushWarning?: boolean;
}

// ============================================================================
// Managed Agent Source Status & Runtime Controls (v1.0: Pi / AGY / Claude / Codex)
// ============================================================================

export type {
  ApprovalAllowPattern,
  ApprovalAuditOutcome,
  ApprovalAuditRecord,
  ApprovalAuditSnapshot,
  ApprovalDecisionBrief,
  ApprovalDenyRuleSuggestion,
  ApprovalRiskLevel,
  PersistedCodeRuleSummary,
  PersistedCommandGuardSummary,
  PersistedDeliveryContractSummary,
  PolicyRuleScope,
  SessionAlwaysAllowRuleSummary,
  ManagedAgentSourceId,
  HarnessPlaybookId,
  LegacyAssetAuditCode,
  ArtifactUninstallMode,
  ArtifactUninstallResult,
  LegacyMigrationResult,
  ManagedArtifactCategory,
  ManagedArtifactsSnapshot,
  LlmActiveRoleView,
  LlmApiFormat,
  LlmAuthHeaderMode,
  LlmConfigSaveRequest,
  LlmConfigSaveResult,
  LlmConfigSnapshot,
  LlmConfigTestRequest,
  LlmConnectivityTestResult,
  LlmModelOption,
  LlmProfileSource,
  LlmProfileUpsertInput,
  LlmProviderPresetId,
  LlmProviderPresetSpec,
  LlmProviderProfileView,
  LlmRoleBinding,
} from '../domain/types.js';

export interface AgentSourceUsage {
  /** 已跟踪的近期会话总数（含活跃与已结束）。 */
  readonly trackedSessions: number;
  /** 近期累计对话轮次。 */
  readonly totalTurns: number;
  /** 近期累计工具执行次数。 */
  readonly totalActions: number;
  /** 近期累计 Token 消耗（含输入、缓存读取与输出）。 */
  readonly totalTokens: number;
  /** 近期累计输出 Token。 */
  readonly outputTokens: number;
  /** 最近一次活跃时间戳（毫秒 epoch）。 */
  readonly lastActivityAt?: number;
  /** 最近一次观测到的模型名称。 */
  readonly latestModel?: string;
}

export type ThirdPartyHookIssueKind = 'broken_binary' | 'coexisting_hook';

export interface ThirdPartyHookMatchEntry {
  /** 所属 Hook 事件名（如 PreToolUse / PermissionRequest / PostToolUse）。 */
  readonly eventName: string;
  /** Antigravity hooks.json 的顶层 provider 键名（仅 Antigravity 存在）。 */
  readonly providerKey?: string;
  /** 原始配置中的 JSON 路径提示（如 hooks.PreToolUse[1] 或 codeisland.PreToolUse[0]）。 */
  readonly jsonPath: string;
  /** matcher 字段（若存在，如 "Bash" / ".*"）。 */
  readonly matcher?: string;
  /** 完整原始 command 字符串（用于精确展示与定向移除校验）。 */
  readonly command: string;
  /** 命中的起始行号（1-based，若能从原文定位）。 */
  readonly line?: number;
  /** 命中的结束行号（1-based，若能从原文定位）。 */
  readonly endLine?: number;
  /** 待删除或修改的最小 JSON 片段（格式化后的该条 hook 对象或外层 matcher 块）。 */
  readonly snippet: string;
  /** 若为 broken_binary，该条目缺失的可执行文件路径。 */
  readonly missingPath?: string;
}

export interface ThirdPartyHookIssue {
  readonly kind: ThirdPartyHookIssueKind;
  readonly name: string;
  readonly missingPath?: string;
  readonly events?: readonly string[];
  readonly configPath?: string;
  readonly entries?: readonly ThirdPartyHookMatchEntry[];
  readonly message: string;
}

export type AdapterHealthState =
  | 'healthy'
  | 'degraded'
  | 'schema_mismatch'
  | 'permission_denied';

export interface AdapterHealthStatus {
  readonly state: AdapterHealthState;
  readonly code?: string;
  readonly message?: string;
  readonly consecutiveFailures: number;
  readonly lastHealthyAt?: number;
  readonly degradedSince?: number;
}

export interface AgentSourceStatus {
  readonly id: ManagedAgentSourceId;
  /** True when live JSONL / transcript monitoring is enabled in Vigil (~/.agentpulse/sources.json). */
  readonly monitoringEnabled: boolean;
  /** True when the agent's local config/session directory or binary is detected on this machine. */
  readonly detectedOnDisk: boolean;
  /** Number of currently tracked live sessions belonging to this source. */
  readonly activeSessionCount: number;
  /** True when Vigil supports installing an optional Hook / Beacon extension for this source. */
  readonly hookSupported: boolean;
  /** True when Vigil's Hook / Beacon extension is currently installed in the agent's config. */
  readonly hookInstalled: boolean;
  /** Display path of the hook/extension config (e.g. ~/.claude/settings.json, ~/.codex/hooks.json). */
  readonly hookConfigPath?: string;
  /** True when Vigil provides a reversible Harness Efficacy Pack (stage checklist + disjoint parallel dispatch) for this agent. */
  readonly harnessPackSupported?: boolean;
  /** True when the fenced Vigil Harness Pack block is currently installed in this agent's global instruction file. */
  readonly harnessPackInstalled?: boolean;
  /** Display path of the global instruction file (e.g. ~/.claude/CLAUDE.md, ~/.codex/AGENTS.md). */
  readonly harnessPackPath?: string;
  /** 当前 Daemon 观测窗口内该数据源的聚合用量统计（会话数、轮次、Token 等）。 */
  readonly usage?: AgentSourceUsage;
  /** Read-only diagnostics for third-party hooks in the same host config (broken binaries or overlapping interactive hooks). */
  readonly hookIssues?: readonly ThirdPartyHookIssue[];
  /** True when Vigil previously observed/installed this source's Hook, the agent is detected on disk, and the Hook is now missing (e.g. overwritten by an external config switcher like CC Switch). */
  readonly hookDrifted?: boolean;
  /** Anti-silent-blindness probe status for private SQLite / RPC / AX adapters. */
  readonly adapterHealth?: AdapterHealthStatus;
}

export type SourceControlOp =
  | 'set_monitoring'
  | 'install_hook'
  | 'uninstall_hook'
  | 'dismiss_hook_drift'
  | 'remove_third_party_hook'
  | 'install_harness_pack'
  | 'uninstall_harness_pack'
  | 'set_harness_playbook'
  | 'promote_harness_pack_top';

// HarnessPlaybookId re-exported from ../domain/types.js above

export type RuntimeGuardrailHintKind = 'file_conflict' | 'trap_recall' | 'file_hint';

export interface RuntimeGuardrailHint {
  readonly kind: RuntimeGuardrailHintKind;
  readonly message: string;
}

export interface SourceControlAction {
  readonly sourceId: ManagedAgentSourceId;
  readonly op: SourceControlOp;
  readonly enabled?: boolean;
  readonly playbookId?: HarnessPlaybookId;
  readonly hookName?: string;
  readonly hookCommands?: readonly string[];
}

export interface SourceControlResult {
  readonly sourceId: ManagedAgentSourceId;
  readonly op: SourceControlOp;
  readonly ok: boolean;
  readonly message?: string;
}

// ============================================================================
// Foreground Host Focus State & Deferral Policy (Phase 4A)
// ============================================================================

export type ForegroundDeferralMode = 'all' | 'gui_only' | 'off';

export interface ClientFocusState {
  readonly frontmostBundleId?: string;
  readonly frontmostAppName?: string;
  readonly frontmostPid?: number;
  /** Visible/mounted Antigravity conversation IDs observed via AXWebArea. */
  readonly mountedAntigravitySessionIds?: readonly string[];
  readonly deferralMode?: ForegroundDeferralMode;
  readonly isScreenLocked?: boolean;
  readonly isDisplaysAsleep?: boolean;
  readonly isScreensaverRunning?: boolean;
  readonly idleSeconds?: number;
  readonly presenceState?: UserPresenceState;
  readonly updatedAt?: number;
}

// ============================================================================
// Harness Efficacy Workshop Snapshot (Phase 4B)
// ============================================================================

export type HarnessWorkshopStatus = 'idle' | 'analyzing' | 'ready' | 'error';

export interface HarnessPlaybookAgentState {
  readonly sourceId: ManagedAgentSourceId;
  readonly enabled: boolean;
  readonly targetPath: string;
  readonly rulePreview: string;
  readonly rulePinnedToTop?: boolean;
  readonly recommended?: boolean;
  readonly recommendReason?: string;
  readonly customRuleDetected?: boolean;
  readonly customRuleExcerpt?: string;
  readonly abStatus?: 'untracked' | 'insufficient_samples' | 'no_baseline' | 'evaluated';
  readonly abVerdict?: string;
  readonly abSampleProgress?: string;
  readonly abComplianceRate?: number;
  readonly abBeforeComplianceRate?: number;
  readonly abNetBenefitScore?: number;
  readonly abEvidenceSummary?: string;
  readonly abRecommendation?: string;
}

export interface HarnessPlaybookCaseDto {
  readonly id: string;
  readonly agent: string;
  readonly projectName: string;
  readonly occurredAt: number;
  readonly summary: string;
  /** 互不依赖的文件分组（仅 basename，最多 4 组，用于直观展示 DAG 拆解结果） */
  readonly fileGroups?: readonly (readonly string[])[];
  /** 精简亮点标签，如 '3 路互不依赖' / '返工 2 次' / '耗时 8.2m' */
  readonly highlightTag?: string;
  /** 仅并行收益 >= 5s 时提供的人类可读节省时长文案，如 '预计可省 18.0s' */
  readonly estimatedSavedLabel?: string;
}

export interface HarnessPlaybookItem {
  readonly id: HarnessPlaybookId;
  readonly title: string;
  readonly subtitle: string;
  readonly mechanism: string;
  readonly evidenceSummary: string;
  readonly evidenceReady: boolean;
  readonly sampleProgress?: string;
  readonly painPointHeadline?: string;
  readonly whyRecommended?: string;
  readonly cases?: readonly HarnessPlaybookCaseDto[];
  readonly agents: readonly HarnessPlaybookAgentState[];
}

export interface HarnessCohortRowDto {
  readonly agent: string;
  readonly scale: 'S' | 'M' | 'L';
  readonly sampleCount: number;
  readonly planUsageRate: number;
  readonly subagentUsageRate: number;
  readonly parallelizableRate: number;
  readonly medianSpeedup?: number;
  readonly reworkRate: number;
  readonly correctionRate: number;
  readonly compactionRate: number;
  readonly medianDurationPerFileMs: number;
  readonly medianTokensPerFile?: number;
  readonly verifiedPassRate?: number;
}

export type HarnessWorkshopInsightActionType =
  | 'rollback_playbook'
  | 'enable_small_task_guard';

export interface HarnessWorkshopInsightDto {
  readonly id: string;
  readonly kind: string;
  readonly scale: string;
  readonly agent?: string;
  readonly title: string;
  readonly summary: string;
  readonly severity: 'info' | 'positive' | 'warning';
  readonly playbookId?: HarnessPlaybookId;
  readonly actionType?: HarnessWorkshopInsightActionType;
  readonly actionLabel?: string;
}

export interface HarnessWorkshopSnapshot {
  readonly status: HarnessWorkshopStatus;
  readonly days: number;
  readonly minSamples: number;
  readonly lastAnalyzedAt?: number;
  readonly durationMs?: number;
  readonly scannedSessions: number;
  readonly totalEpisodes: number;
  readonly mutatingEpisodes: number;
  readonly scaleCounts: { readonly S: number; readonly M: number; readonly L: number };
  readonly playbooks: readonly HarnessPlaybookItem[];
  readonly recommendationCount?: number;
  readonly matrix: readonly HarnessCohortRowDto[];
  readonly insights: readonly HarnessWorkshopInsightDto[];
  readonly errorMessage?: string;
}

// ============================================================================
// Task Cost Audit Workshop Snapshot (Cost-Audit IPC)
// ============================================================================

export type CostAuditStatus = 'idle' | 'analyzing' | 'ready' | 'error';

export type CostWasteKindDto =
  | 'giant_tool_snowball'
  | 'rework_trap_tax'
  | 'subagent_redundancy'
  | 'small_task_overkill'
  | 'long_context_drag'
  | 'cache_cliff';

export type CostActionKindDto = 'enable_playbook' | 'distill_asset' | 'habit_tip';

export interface CostWasteFindingDto {
  readonly kind: CostWasteKindDto;
  readonly severity: 'high' | 'medium';
  readonly title: string;
  readonly summary: string;
  readonly wastedBurnTokens: number;
  readonly amplifiedCacheTokens: number;
  readonly evidenceTurnSeqs: readonly number[];
  readonly highlightTool?: string;
  readonly highlightTarget?: string;
  readonly actionKind: CostActionKindDto;
  readonly recommendedPlaybookId?: string;
  readonly habitTip?: string;
}

export interface TaskSubagentNodeDto {
  readonly id: string;
  readonly sourceKind: 'child_session' | 'meta_run';
  readonly agent: string;
  readonly model?: string;
  readonly turns: number;
  readonly burnInput: number;
  readonly burnOutput: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly costUsd?: number;
  readonly exitCode?: number;
  readonly failed: boolean;
  readonly duplicateReadFiles: readonly string[];
  readonly startedAt: number;
  readonly durationMs: number;
}

export interface TaskTurnPointDto {
  readonly seq: number;
  readonly timestamp: number;
  readonly model?: string;
  readonly burnInput: number;
  readonly burnOutput: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly contextSize: number;
  readonly contextDelta: number;
  readonly toolNames: readonly string[];
  readonly toolResultBytes: number;
  readonly flags: readonly CostWasteKindDto[];
  readonly note?: string;
}

export interface TaskCostUnitDto {
  readonly taskId: string;
  readonly sessionId: string;
  readonly agent: string;
  readonly projectKey?: string;
  readonly intentTitle: string;
  readonly startedAt: number;
  readonly endedAt: number;
  readonly durationMs: number;
  readonly scale: 'read_only' | 'S' | 'M' | 'L';
  readonly mutatedFiles: number;
  readonly verifiedPass: boolean;
  readonly turnCount: number;
  readonly mainBurnInput: number;
  readonly mainBurnOutput: number;
  readonly mainCacheRead: number;
  readonly mainCacheWrite: number;
  readonly totalBurnInput: number;
  readonly totalBurnOutput: number;
  readonly totalCacheRead: number;
  readonly totalCacheWrite: number;
  readonly costUsd?: number;
  readonly subagents: readonly TaskSubagentNodeDto[];
  readonly subagentBurnTokens: number;
  readonly failedSubagentCount: number;
  readonly duplicateReadCount: number;
  readonly estimatedWastedBurnTokens: number;
  readonly wasteRatio: number;
  readonly findings: readonly CostWasteFindingDto[];
  readonly topTools: readonly {
    readonly tool: string;
    readonly calls: number;
    readonly avgBurnPerCall: number;
    readonly totalResultBytes: number;
  }[];
  readonly turnTimeline: readonly TaskTurnPointDto[];
}

export interface BehaviorInsightCardDto {
  readonly id: string;
  readonly kind: CostWasteKindDto;
  readonly severity: 'high' | 'medium';
  readonly title: string;
  readonly evidence: string;
  readonly suggestion: string;
  readonly affectedTaskCount: number;
  readonly estimatedSaveableBurnTokens: number;
  readonly actionKind: CostActionKindDto;
  readonly recommendedPlaybookId?: string;
  readonly sampleTaskIds: readonly string[];
}

export interface CostAuditAgentRowDto {
  readonly agent: string;
  readonly taskCount: number;
  readonly subagentCallCount: number;
  readonly burnInput: number;
  readonly burnOutput: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly estimatedWastedBurnTokens: number;
}

export interface CostAuditTotalsDto {
  readonly taskCount: number;
  readonly sessionCount: number;
  readonly subagentCallCount: number;
  readonly burnInput: number;
  readonly burnOutput: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly subagentBurnTokens: number;
  readonly estimatedWastedBurnTokens: number;
  readonly wasteRatio: number;
  readonly costUsd?: number;
}

export interface EfficiencyGuardHitItemDto {
  readonly hitId: string;
  readonly timestamp: number;
  readonly agent: string;
  readonly projectKey?: string;
  readonly ruleId: string;
  readonly targetLabel: string;
  readonly actionLabel: string;
  readonly savedBytes?: number;
  readonly estimatedSavedTokens: number;
}

export interface EfficiencyGuardScorecardDto {
  readonly totalIntercepts: number;
  readonly repeatLargeReadIntercepts: number;
  readonly runawayCommandIntercepts: number;
  readonly errorLoopBrakeIntercepts: number;
  readonly coldCacheHandoffCount: number;
  readonly savedReadBytes: number;
  readonly estimatedSavedTokens: number;
  readonly estimatedSavedMinutes: number;
  readonly recentHits: readonly EfficiencyGuardHitItemDto[];
}

export interface EfficiencyGuardOpportunityDto {
  readonly guardId: 'repeat_large_read' | 'runaway_command' | 'cold_cache_alert';
  readonly historicalCount: number;
  readonly affectedTaskCount: number;
  readonly estimatedSaveableTokens: number;
  readonly sampleDetail?: string;
}

export interface CostAuditSnapshot {
  readonly status: CostAuditStatus;
  readonly days: number;
  readonly updatedAt: number;
  readonly totals: CostAuditTotalsDto;
  readonly byAgent: readonly CostAuditAgentRowDto[];
  readonly behaviorInsights: readonly BehaviorInsightCardDto[];
  readonly topTasks: readonly TaskCostUnitDto[];
  readonly guardrailScorecard?: EfficiencyGuardScorecardDto;
  readonly guardrailOpportunities?: readonly EfficiencyGuardOpportunityDto[];
  readonly errorMessage?: string;
}

// ============================================================================
// Unix Domain Socket NDJSON Protocol (Client <-> AgentPulse Daemon)
// ============================================================================

export type LiveCorrectionKind =
  | 'approval_deny'
  | 'approval_deny_rule'
  | 'wave_rollback'
  | 'manual_interrupt'
  | 'copy_steering'
  | 'cold_cache_handoff';

export interface LiveCorrectionEventInput {
  readonly kind: LiveCorrectionKind;
  readonly agent: string;
  readonly cwd?: string;
  readonly projectName?: string;
  readonly title: string;
  readonly detail?: string;
  readonly command?: string;
  readonly reason?: string;
  readonly sessionId?: string;
  readonly timestamp?: number;
  readonly eventId?: string;
}

export interface PolicyRuleMutationResult {
  readonly ok: boolean;
  readonly audit?: ApprovalAuditSnapshot;
  readonly notice?: string;
  readonly error?: string;
}

export interface BtwEphemeralTurnDto {
  readonly question: string;
  readonly answer: string;
  readonly createdAt: number;
  readonly modelLabel?: string;
}

export type BtwAskErrorCodeDto =
  | 'no_credentials'
  | 'llm_disabled_by_policy'
  | 'rate_limited'
  | 'timeout'
  | 'cancelled'
  | 'network_error'
  | 'auth_failed'
  | 'quota_or_upstream'
  | 'wave_not_found'
  | 'empty_question';

export interface BtwAskUsageDto {
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly cacheHitTokens?: number;
}

export interface BtwAskChunkPayload {
  readonly requestId: string;
  readonly waveId: string;
  readonly seq: number;
  readonly delta: string;
}

export interface BtwAskResultPayload {
  readonly requestId: string;
  readonly waveId: string;
  readonly ok: boolean;
  readonly answer?: string;
  readonly channel?: 'http_direct' | 'copy_fallback';
  readonly modelLabel?: string;
  readonly source?: string;
  readonly latencyMs?: number;
  readonly usage?: BtwAskUsageDto;
  readonly errorCode?: BtwAskErrorCodeDto;
  readonly userMessage?: string;
  readonly fallbackPrompt?: string;
  readonly redactedCount?: number;
}

export interface BtwAskResponder {
  emitChunk(chunk: BtwAskChunkPayload): void;
  emitResult(result: BtwAskResultPayload): void;
}

export type IpcClientMessage =
  | { readonly type: 'subscribe' }
  | { readonly type: 'get_snapshot' }
  | { readonly type: 'ping'; readonly ts?: number }
  | { readonly type: 'beacon'; readonly event: BeaconEvent }
  | {
      readonly type: 'request_diagnose';
      readonly sessionId: string;
      readonly episodeId?: string;
      readonly turnId?: string;
    }
  | {
      readonly type: 'interaction_request';
      readonly request: InteractionRequest;
    }
  | {
      readonly type: 'interaction_response';
      readonly response: InteractionResponse;
    }
  | {
      readonly type: 'asset_decision';
      readonly decision: AssetDecisionRequest;
    }
  | {
      readonly type: 'asset_ai_review';
      readonly candidateId: string;
      readonly force?: boolean;
    }
  | {
      readonly type: 'asset_ai_refine';
      readonly candidateId: string;
      readonly instruction: string;
      readonly currentTitle?: string;
      readonly currentDraft?: string;
      readonly currentExportKind?: AssetExportKind;
    }
  | {
      readonly type: 'source_control';
      readonly control: SourceControlAction;
    }
  | {
      readonly type: 'client_focus_state';
      readonly state: ClientFocusState;
    }
  | {
      readonly type: 'focus_filter_update';
      readonly focusMineOnly: boolean;
      readonly claimedKeys?: readonly string[];
      readonly identityAliases?: readonly string[];
    }
  | {
      readonly type: 'harness_workshop_refresh';
      readonly days?: number;
    }
  | {
      readonly type: 'cost_audit_refresh';
      readonly days?: number;
      readonly sync?: boolean;
    }
  | {
      readonly type: 'workspace_display_config';
      readonly idleRetentionMinutes?: number;
      readonly maxWorkspaces?: number;
      readonly pinnedWorkspaceIds?: readonly string[];
    }
  | {
      readonly type: 'clear_completed_workspaces';
    }
  | {
      readonly type: 'runtime_guardrail_config';
      readonly enabled?: boolean;
      readonly dangerousCommandGuardEnabled?: boolean;
      readonly headlessGitGuardEnabled?: boolean;
      /** @deprecated 「重复通读大文件」护栏已正式退场，保留字段仅用于向后兼容。 */
      readonly preventRepeatLargeReadEnabled?: boolean;
      readonly preventRunawayCommandEnabled?: boolean;
      readonly preventInteractiveHangEnabled?: boolean;
      readonly secretGuardEnabled?: boolean;
      readonly coldCacheAlertEnabled?: boolean;
      readonly cacheKeepaliveEnabled?: boolean;
      readonly cacheKeepaliveMaxPings?: number;
      readonly cacheKeepalivePauseOnBattery?: boolean;
      readonly cacheKeepaliveMinContextTokens?: number;
      readonly agyIslandQuestionReplyEnabled?: boolean;
      readonly steeringAutonomyMode?: 'observe' | 'assist' | 'autopilot';
      readonly immuneRuleModes?: Partial<ImmuneRuleModeMap> & {
        readonly shadow_code_redline_stop?: 'shadow' | 'soft_block';
      };
      readonly trustedProjects?: readonly string[];
      readonly dangerousCommandExcludeProjects?: readonly string[];
      readonly gitPushAndReleaseGuardEnabled?: boolean;
      readonly gitPushAndReleaseExcludeProjects?: readonly string[];
    }
  | { readonly type: 'managed_artifacts_refresh' }
  | {
      readonly type: 'managed_artifacts_uninstall';
      readonly artifactId?: string;
      readonly category?: ManagedArtifactCategory;
      readonly mode?: ArtifactUninstallMode;
    }
  | { readonly type: 'managed_artifacts_migrate' }
  | { readonly type: 'llm_config_refresh' }
  | {
      readonly type: 'llm_config_save';
      readonly requestId: string;
      readonly config: LlmConfigSaveRequest;
    }
  | {
      readonly type: 'llm_config_test';
      readonly requestId: string;
      readonly target: LlmConfigTestRequest;
    }
  | { readonly type: 'approval_audit_refresh' }
  | {
      readonly type: 'revoke_always_allow_rule';
      readonly sessionId?: string;
      readonly ruleKey?: string;
      readonly clearAll?: boolean;
    }
  | {
      readonly type: 'rollback_wave_checkpoint';
      readonly requestId: string;
      readonly cwd: string;
      readonly waveId: string;
      readonly checkpointId?: string;
      readonly filePaths?: readonly string[];
      readonly reason?: string;
    }
  | {
      readonly type: 'undo_wave_rollback';
      readonly requestId: string;
      readonly cwd: string;
      readonly waveId: string;
      readonly checkpointId?: string;
    }
  | {
      readonly type: 'policy_rule_upsert';
      readonly scope: 'global' | 'private_project';
      readonly cwd?: string;
      readonly ruleId?: string;
      readonly pattern: string;
      readonly action: 'deny' | 'confirm' | 'allow';
      readonly reason: string;
      readonly enabled?: boolean;
      readonly excludeProjects?: readonly string[];
    }
  | {
      readonly type: 'policy_rule_delete';
      readonly filePath: string;
      readonly ruleId: string;
    }
  | {
      readonly type: 'policy_code_rule_upsert';
      readonly scope: 'global' | 'private_project';
      readonly cwd?: string;
      readonly ruleId?: string;
      readonly files: readonly string[];
      readonly exclude?: readonly string[];
      readonly forbidPattern?: string;
      readonly forbidImportsFrom?: readonly string[];
      readonly commentPolicy?: {
        readonly mode: 'off' | 'structured_only';
        readonly allowUrls?: boolean;
        readonly allowIssueRefs?: boolean;
        readonly issueRefPattern?: string;
        readonly allowLanguageDocLinks?: boolean;
        readonly allowDocstrings?: boolean;
        readonly scope?: 'added_lines_only' | 'whole_file';
      };
      readonly protectPath?: boolean;
      readonly ignoreCommentLines?: boolean;
      readonly severity: 'red' | 'amber';
      readonly reason: string;
      readonly fixHint?: string;
      readonly enabled?: boolean;
      readonly excludeProjects?: readonly string[];
    }
  | {
      readonly type: 'policy_code_rule_delete';
      readonly filePath: string;
      readonly ruleId: string;
    }
  | {
      readonly type: 'policy_delivery_contract_upsert';
      readonly scope: 'global' | 'private_project';
      readonly cwd?: string;
      readonly ruleId?: string;
      readonly whenModified: readonly string[];
      readonly exclude?: readonly string[];
      readonly requireVerify: readonly string[];
      readonly label: string;
      readonly verifyHint: string;
      readonly enabled?: boolean;
      readonly excludeProjects?: readonly string[];
    }
  | {
      readonly type: 'policy_delivery_contract_delete';
      readonly filePath: string;
      readonly ruleId: string;
    }
  | {
      readonly type: 'record_live_correction';
      readonly kind: LiveCorrectionKind;
      readonly agent: string;
      readonly cwd?: string;
      readonly projectName?: string;
      readonly title: string;
      readonly detail?: string;
      readonly command?: string;
      readonly reason?: string;
      readonly sessionId?: string;
    }
  | {
      readonly type: 'headless_steer_enqueue';
      readonly requestId: string;
      readonly cwd: string;
      readonly sessionId?: string;
      readonly mode: HeadlessSteeringMode;
      readonly message: string;
      readonly attachments?: readonly string[];
      readonly terminateStalledProcess?: boolean;
    }
  | {
      readonly type: 'headless_steer_clear';
      readonly requestId: string;
      readonly cwd: string;
      readonly sessionId?: string;
    }
  | {
      readonly type: 'session_force_settle';
      readonly requestId: string;
      readonly cwd: string;
      readonly sessionId?: string;
      readonly reason?: string;
    }
  | {
      readonly type: 'orchestrator_post_comment';
      readonly requestId: string;
      readonly provider: string;
      readonly issueId: string;
      readonly cwd?: string;
      readonly content: string;
      readonly attachments?: readonly string[];
    }
  | { readonly type: 'notify_config_get'; readonly requestId: string }
  | {
      readonly type: 'notify_config_update';
      readonly requestId: string;
      readonly config: RemoteNotifyConfig;
    }
  | { readonly type: 'notify_test'; readonly requestId: string; readonly channelId?: string }
  | {
      readonly type: 'worktree_create';
      readonly requestId: string;
      readonly repoRoot: string;
      readonly baseRef?: string;
      readonly branchSlug: string;
      readonly targetDir?: string;
    }
  | {
      readonly type: 'worktree_inspect';
      readonly requestId: string;
      readonly worktreePath: string;
      readonly baseRef?: string;
    }
  | {
      readonly type: 'worktree_merge_back';
      readonly requestId: string;
      readonly mainRepoRoot: string;
      readonly worktreePath: string;
      readonly branch: string;
      readonly strategy?: WorktreeMergeStrategy;
    }
  | {
      readonly type: 'worktree_remove';
      readonly requestId: string;
      readonly mainRepoRoot: string;
      readonly worktreePath: string;
      readonly deleteBranch?: boolean;
      readonly force?: boolean;
    }
  | {
      readonly type: 'distill_policy_update';
      readonly patch: Partial<DistillPolicyConfig>;
    }
  | {
      readonly type: 'distill_scan_now';
      readonly includeSemanticJudge?: boolean;
    }
  | {
      readonly type: 'distill_rescue_rejected';
      readonly fingerprint: string;
    }
  | { readonly type: 'dismiss_migration_notice' }
  | {
      readonly type: 'live_distill_action';
      readonly promptId: string;
      readonly action: 'promote' | 'dismiss';
      readonly dismissReason?: AssetDismissReason;
    }
  | {
      readonly type: 'distill_mark_seen';
      readonly candidateIds?: readonly string[];
    }
  | {
      readonly type: 'legacy_audit_action';
      readonly assetId: string;
      readonly code: LegacyAssetAuditCode;
      readonly action: 'keep' | 'narrow';
      readonly narrowPattern?: string;
    }
  | {
      readonly type: 'distill_disable_asset';
      readonly assetId: string;
    }
  | {
      readonly type: 'distill_evolve_skill';
      readonly assetId: string;
      readonly action: 'escalate_l3_gate' | 'revoke_l3_gate';
    }
  | {
      readonly type: 'distill_promote_asset_global';
      readonly assetId: string;
    }
  | {
      readonly type: 'distill_demote_asset_project';
      readonly assetId: string;
    }
  | { readonly type: 'retrospective_list' }
  | {
      readonly type: 'retrospective_run';
      readonly projectKey: string;
      readonly force?: boolean;
    }
  | {
      readonly type: 'retrospective_decide_item';
      readonly projectKey: string;
      readonly itemId: string;
      readonly action: RetrospectiveItemDecisionAction;
    }
  | { readonly type: 'llm_usage_audit_get'; readonly limit?: number }
  | {
      readonly type: 'immune_trace_get';
      readonly requestId?: string;
      readonly traceId: string;
    }
  | {
      readonly type: 'immune_trace_feedback';
      readonly requestId?: string;
      readonly traceId: string;
      readonly feedback: ImmuneUserFeedback;
      readonly note?: string;
    }
  | {
      readonly type: 'checklist_waive';
      readonly requestId?: string;
      readonly sessionId: string;
      readonly waveId?: string;
      readonly itemIds?: readonly string[];
      readonly waiveAll?: boolean;
      readonly note?: string;
    }
  | {
      readonly type: 'btw_ask';
      readonly requestId: string;
      readonly waveId: string;
      readonly sessionId: string;
      readonly question: string;
      readonly history?: readonly BtwEphemeralTurnDto[];
    }
  | {
      readonly type: 'btw_ask_cancel';
      readonly requestId: string;
      readonly waveId?: string;
    }
  | {
      readonly type: 'immune_audit_summary';
      readonly requestId?: string;
      readonly sinceDays?: number;
    }
  | {
      readonly type: 'context_ablation_scan';
      readonly requestId?: string;
      readonly windowDays?: number;
    }
  | {
      readonly type: 'context_ablation_archive';
      readonly requestId?: string;
      readonly assetId: string;
    }
  | {
      readonly type: 'context_ablation_restore';
      readonly requestId?: string;
      readonly assetId: string;
    }
  | {
      readonly type: 'hygiene_session_audit';
      readonly requestId?: string;
      readonly sinceDays?: number;
    }
  | {
      readonly type: 'hygiene_snooze';
      readonly requestId?: string;
      readonly sessionId: string;
      readonly mode: HygieneSnoozeMode;
      readonly turns?: number;
      readonly durationMs?: number;
      readonly contextFillRatio?: number;
      readonly traceId?: string;
    }
  | {
      readonly type: 'flight_timeline_list';
      readonly requestId: string;
      readonly cwd: string;
      readonly waveId?: string;
      readonly sessionId?: string;
      readonly limit?: number;
    }
  | {
      readonly type: 'flight_anchor_diff';
      readonly requestId: string;
      readonly cwd: string;
      readonly checkpointId: string;
      readonly compareToCheckpointId?: string;
    }
  | {
      readonly type: 'flight_rollback_anchor';
      readonly requestId: string;
      readonly cwd: string;
      readonly checkpointId: string;
      readonly waveId?: string;
      readonly filePaths?: readonly string[];
      readonly reason?: string;
      readonly allowPeerOverlap?: boolean;
    }
  | { readonly type: 'context_policy_get' }
  | {
      readonly type: 'context_policy_update';
      readonly target: 'headless_default' | 'agent';
      readonly sourceId?: ManagedAgentSourceId;
      readonly preset: ContextCompactPresetId;
      readonly forceTakeover?: boolean;
    }
  | {
      readonly type: 'context_policy_reset_agent';
      readonly sourceId: ManagedAgentSourceId;
    }
  | {
      readonly type: 'context_policy_adopt_external';
      readonly sourceId: ManagedAgentSourceId;
    }
  | {
      readonly type: 'auto_compact_audit_get';
      readonly windowDays?: number;
      readonly limit?: number;
    }
  | {
      readonly type: 'auto_compact_audit_clear';
    }
  | {
      readonly type: 'otlp_receiver_get';
    }
  | {
      readonly type: 'otlp_receiver_config';
      readonly enabled?: boolean;
      readonly port?: number;
    }
  | {
      readonly type: 'otlp_tool_control';
      readonly toolId: OtlpToolId;
      readonly action: OtlpToolControlAction;
    }
  | {
      readonly type: 'local_hooks_refresh';
    }
  | {
      readonly type: 'local_hooks_mutate';
      readonly hookId: string;
      readonly action: LocalHookMutationAction;
    }
  | {
      readonly type: 'command_slo_suppress';
      readonly requestId?: string;
      readonly sessionId?: string;
      readonly commandKey: string;
      readonly projectCwd?: string;
      readonly mode: CommandSloSuppressMode;
      readonly durationMs?: number;
    }
  | {
      readonly type: 'command_slo_config_get';
      readonly requestId?: string;
    }
  | {
      readonly type: 'command_slo_set_sensitivity';
      readonly requestId?: string;
      readonly sensitivity: CommandStallSensitivity;
    }
  | {
      readonly type: 'command_slo_remove_override';
      readonly requestId?: string;
      readonly key?: string;
      readonly clearAll?: boolean;
    }
  | {
      readonly type: 'host_presence_update';
      readonly isSleeping: boolean;
      readonly isScreenLocked: boolean;
      readonly isLowPowerMode: boolean;
      readonly isOnBattery: boolean;
    }
  | {
      readonly type: 'cache_keepalive_session_toggle';
      readonly sessionId: string;
      readonly paused: boolean;
    }
  | {
      readonly type: 'cache_keepalive_audit_get';
      readonly requestId?: string;
      readonly windowDays?: number;
      readonly limit?: number;
    }
  | {
      readonly type: 'cache_keepalive_audit_clear';
      readonly requestId?: string;
    }
  | {
      readonly type: 'cache_keepalive_sidecar_install';
      readonly requestId?: string;
      readonly uninstall?: boolean;
    };

export type IpcServerMessage =
  | {
      readonly type: 'snapshot';
      readonly sessions: readonly LiveSessionSnapshot[];
      readonly workspaces?: readonly WorkspaceSummary[];
      readonly notch?: NotchPillState;
      readonly llmUsage?: LlmUsageSummary;
      readonly pendingInteractions?: readonly InteractionRequest[];
      readonly assetCandidates?: readonly AssetCandidate[];
      readonly distilledObservability?: DistilledObservabilitySnapshot;
      readonly agentSources?: readonly AgentSourceStatus[];
      readonly harnessWorkshop?: HarnessWorkshopSnapshot;
      readonly managedArtifacts?: ManagedArtifactsSnapshot;
      readonly llmConfig?: LlmConfigSnapshot;
      readonly approvalAudit?: ApprovalAuditSnapshot;
      readonly projectRetrospective?: ProjectRetrospectiveSnapshot;
      readonly contextPolicy?: ContextPolicySnapshot;
      readonly autoCompactAudit?: AutoCompactAuditSnapshot;
      readonly otlpReceiver?: OtlpReceiverStatus;
      readonly commandSloConfig?: CommandSloConfigSnapshot;
      readonly ts: number;
    }
  | {
      readonly type: 'session_update';
      readonly session: LiveSessionSnapshot;
      readonly workspaces?: readonly WorkspaceSummary[];
      readonly notch?: NotchPillState;
      readonly llmUsage?: LlmUsageSummary;
      readonly ts: number;
    }
  | {
      readonly type: 'session_removed';
      readonly sessionId: string;
      readonly workspaces?: readonly WorkspaceSummary[];
      readonly notch?: NotchPillState;
      readonly ts: number;
    }
  | {
      readonly type: 'interaction_prompt';
      readonly request: InteractionRequest;
      readonly ts: number;
    }
  | {
      readonly type: 'interaction_resolved';
      readonly requestId: string;
      readonly action: InteractionAction;
      readonly ts: number;
    }
  | {
      readonly type: 'interaction_result';
      readonly response: InteractionResponse;
      readonly ts: number;
    }
  | {
      readonly type: 'asset_candidates_update';
      readonly assetCandidates: readonly AssetCandidate[];
      readonly lastDecision?: AssetDecisionResult;
      readonly rejectedCandidates?: readonly RejectedAtomRecord[];
      readonly totalRejectedCount?: number;
      readonly distillPolicy?: DistillPolicyConfig;
      readonly migrationNotice?: UpgradeMigrationNotice;
      readonly legacyAuditFindings?: readonly LegacyAssetAuditFinding[];
      readonly idleBudgetStatus?: DistillIdleBudgetStatus;
      readonly liveDistillPrompts?: readonly LiveDistillPrompt[];
      readonly unreadCandidateCount?: number;
      readonly unreadCandidateIds?: readonly string[];
      readonly distilledObservability?: DistilledObservabilitySnapshot;
      readonly ts: number;
    }
  | {
      readonly type: 'asset_ai_review_result';
      readonly candidateId: string;
      readonly ok: boolean;
      readonly review?: AssetAiReview;
      readonly error?: string;
      readonly ts: number;
    }
  | {
      readonly type: 'agent_sources_update';
      readonly agentSources: readonly AgentSourceStatus[];
      readonly lastResult?: SourceControlResult;
      readonly ts: number;
    }
  | {
      readonly type: 'harness_workshop_update';
      readonly workshop: HarnessWorkshopSnapshot;
      readonly ts: number;
    }
  | {
      readonly type: 'cost_audit_snapshot';
      readonly snapshot: CostAuditSnapshot;
      readonly ts?: number;
    }
  | {
      readonly type: 'managed_artifacts_update';
      readonly snapshot: ManagedArtifactsSnapshot;
      readonly lastActionMessage?: string;
      readonly lastActionOk?: boolean;
      readonly ts: number;
    }
  | {
      readonly type: 'llm_config_snapshot';
      readonly snapshot: LlmConfigSnapshot;
      readonly ts: number;
    }
  | {
      readonly type: 'llm_config_save_result';
      readonly requestId: string;
      readonly result: LlmConfigSaveResult;
      readonly ts: number;
    }
  | {
      readonly type: 'llm_config_test_result';
      readonly requestId: string;
      readonly result: LlmConnectivityTestResult;
      readonly ts: number;
    }
  | {
      readonly type: 'approval_audit_update';
      readonly audit: ApprovalAuditSnapshot;
      readonly lastRuleNotice?: string;
      readonly ts: number;
    }
  | {
      readonly type: 'wave_checkpoint_result';
      readonly requestId: string;
      readonly action: 'rollback' | 'undo';
      readonly cwd: string;
      readonly waveId: string;
      readonly ok: boolean;
      readonly summary: string;
      readonly restoredCount?: number;
      readonly removedCount?: number;
      readonly error?: string;
      readonly ts: number;
    }
  | {
      readonly type: 'headless_control_result';
      readonly requestId: string;
      readonly action: HeadlessControlAction;
      readonly cwd: string;
      readonly sessionId?: string;
      readonly ok: boolean;
      readonly summary: string;
      readonly error?: string;
      readonly ts: number;
    }
  | {
      readonly type: 'ack';
      readonly requestType: string;
      readonly ok: boolean;
      readonly detail?: string;
      readonly message?: string;
      readonly runtimeHint?: RuntimeGuardrailHint;
      readonly ts: number;
    }
  | {
      readonly type: 'error';
      readonly message: string;
      readonly ts: number;
    }
  | {
      readonly type: 'pong';
      readonly ts: number;
    }
  | {
      readonly type: 'notify_config_snapshot';
      readonly requestId?: string;
      readonly config: RemoteNotifyConfig;
      readonly presenceState?: UserPresenceState;
      readonly error?: string;
    }
  | {
      readonly type: 'notify_test_result';
      readonly requestId: string;
      readonly ok: boolean;
      readonly summary: string;
      readonly results?: readonly OutboundChannelDispatchResult[];
    }
  | {
      readonly type: 'local_notification';
      readonly id: string;
      readonly eventKind: OutboundNotifyEventKind;
      readonly title: string;
      readonly subtitle?: string;
      readonly body: string;
      readonly workspaceId?: string;
      readonly cwd?: string;
      readonly sessionId?: string;
      readonly requestId?: string;
      readonly severity: OutboundNotifySeverity;
      readonly createdAt: number;
    }
  | {
      readonly type: 'interaction_remote_notified';
      readonly requestId: string;
      readonly channels: readonly string[];
      readonly supportsRemoteDecision: boolean;
      readonly sentAt: number;
    }
  | {
      readonly type: 'worktree_action_result';
      readonly requestId: string;
      readonly result: WorktreeActionResult;
    }
  | {
      readonly type: 'retrospective_snapshot';
      readonly snapshot: ProjectRetrospectiveSnapshot;
      readonly lastActionMessage?: string;
      readonly lastActionOk?: boolean;
      readonly lastAdoptedAssetId?: string;
      readonly ts: number;
    }
  | { readonly type: 'llm_usage_audit_update'; readonly audit: LlmUsageAuditSnapshot; readonly ts: number }
  | {
      readonly type: 'immune_trace_detail';
      readonly requestId?: string;
      readonly ok: boolean;
      readonly traceId: string;
      readonly trace?: ImmuneTraceRecord;
      readonly error?: string;
      readonly ts: number;
    }
  | {
      readonly type: 'immune_trace_feedback_result';
      readonly requestId?: string;
      readonly ok: boolean;
      readonly traceId: string;
      readonly feedback: ImmuneUserFeedback;
      readonly message: string;
      readonly ts: number;
    }
  | {
      readonly type: 'checklist_waive_result';
      readonly requestId?: string;
      readonly ok: boolean;
      readonly sessionId: string;
      readonly waivedCount: number;
      readonly message: string;
      readonly ts: number;
    }
  | ({
      readonly type: 'btw_ask_chunk';
    } & BtwAskChunkPayload)
  | ({
      readonly type: 'btw_ask_result';
    } & BtwAskResultPayload)
  | {
      readonly type: 'immune_audit_summary_result';
      readonly requestId?: string;
      readonly ok: boolean;
      readonly summary: ImmuneAuditSummarySnapshot;
      readonly ts: number;
    }
  | {
      readonly type: 'context_ablation_snapshot';
      readonly requestId?: string;
      readonly ok: boolean;
      readonly snapshot?: ContextAblationSnapshot;
      readonly error?: string;
      readonly ts: number;
    }
  | {
      readonly type: 'context_ablation_action_result';
      readonly requestId?: string;
      readonly ok: boolean;
      readonly result: ContextAblationActionResult;
      readonly ts: number;
    }
  | {
      readonly type: 'hygiene_session_audit_result';
      readonly requestId?: string;
      readonly ok: boolean;
      readonly snapshot: SessionHygieneAuditSnapshot;
      readonly ts: number;
    }
  | {
      readonly type: 'hygiene_snooze_result';
      readonly requestId?: string;
      readonly ok: boolean;
      readonly sessionId: string;
      readonly mode: HygieneSnoozeMode;
      readonly error?: string;
    }
  | {
      readonly type: 'flight_timeline_result';
      readonly requestId: string;
      readonly snapshot: FlightTimelineSnapshot;
      readonly ts: number;
    }
  | {
      readonly type: 'flight_anchor_diff_result';
      readonly requestId: string;
      readonly diff: FlightAnchorDiffResult;
      readonly ts: number;
    }
  | {
      readonly type: 'flight_rollback_result';
      readonly requestId: string;
      readonly result: WaveCheckpointRollbackResult;
      readonly status?: 'ok' | 'blocked_by_peer_conflict' | 'error';
      readonly peerConflictPaths?: readonly string[];
      readonly safeRollbackPaths?: readonly string[];
      readonly bashUntrackedPaths?: readonly string[];
      readonly timeline?: FlightTimelineSnapshot;
      readonly ts: number;
    }
  | {
      readonly type: 'context_policy_snapshot';
      readonly snapshot: ContextPolicySnapshot;
    }
  | {
      readonly type: 'auto_compact_audit_snapshot';
      readonly snapshot: AutoCompactAuditSnapshot;
      readonly ts: number;
    }
  | {
      readonly type: 'cache_keepalive_audit_snapshot';
      readonly snapshot: CacheKeepaliveAuditSnapshot;
      readonly ts: number;
    }
  | {
      readonly type: 'otlp_receiver_status';
      readonly status: OtlpReceiverStatus;
      readonly ts: number;
    }
  | {
      readonly type: 'local_hooks_update';
      readonly snapshot: LocalHooksSnapshot;
      readonly ts: number;
    }
  | {
      readonly type: 'local_hooks_mutate_result';
      readonly result: LocalHookMutationResult;
      readonly ts: number;
    }
  | {
      readonly type: 'command_slo_config_snapshot';
      readonly requestId?: string;
      readonly ok: boolean;
      readonly config: CommandSloConfigSnapshot;
      readonly error?: string;
      readonly ts: number;
    };

export type LiveStateSnapshot = Extract<IpcServerMessage, { type: 'snapshot' }>;

// ============================================================================
// Live Ports (Hexagonal Boundaries for M3 Daemon)
// ============================================================================

export interface LiveFactsBatch {
  readonly sessionId: string;
  readonly agentType: string;
  readonly cwd: string;
  readonly sourcePath: string;
  /** Distinguishes local disk tailers from loopback OTLP ingestion for safe dual-source deduplication. */
  readonly ingestSource?: 'disk' | 'otlp';
  readonly events: readonly FactEvent[];
  /** True when the tailer performed a full re-parse (e.g. file truncated or branch switched). */
  readonly reset?: boolean;
  readonly warnings: readonly string[];
}

export interface LiveIngestionPort {
  start(onBatch: (batch: LiveFactsBatch) => void): Promise<void>;
  stop(): Promise<void>;
}

export interface ExternalTaskLookupInput {
  readonly cwd: string;
  readonly provider?: string;
  readonly workspaceId?: string;
  readonly taskShortId?: string;
  readonly issueId?: string;
  readonly identityAliases?: readonly string[];
}

export interface ExternalTaskResolverPort {
  readonly provider: string;
  readonly providerLabel?: string;
  canResolve?(input: ExternalTaskLookupInput): boolean;
  resolveTaskContext(input: ExternalTaskLookupInput): Promise<ExternalTaskContext | undefined>;
}

// ============================================================================
// Extensible Session Footprint Probe Port (Adapter Seam for 10+ Agents)
// ============================================================================

export interface SessionFootprintProbeInput {
  readonly sessionId: string;
  readonly agentType: string;
  readonly cwd: string;
  readonly sourcePath?: string;
  /** Candidate ephemeral/temp paths observed in Layer 1 facts for this session. */
  readonly observedTempPaths?: readonly string[];
}

export interface SessionFootprintProbePort {
  probe(input: SessionFootprintProbeInput): Promise<SessionDiskFootprint | undefined>;
}

// ============================================================================
// Wave-Scoped Read-Only Diff Fetcher Port (for 0-Token Silent Risk Radar)
// ============================================================================

export interface WaveDiffFetchInput {
  readonly cwd: string;
  /** Exact project-relative file paths mutated in the target wave (`codeChanges`). */
  readonly filePaths: readonly string[];
  readonly maxBytesPerFile?: number;
  readonly maxTotalBytes?: number;
}

export interface WaveDiffFetcherPort {
  fetchWaveDiffs(input: WaveDiffFetchInput): Promise<readonly WaveFileDiffInput[]>;
}

export interface WaveCheckpointActionResult {
  readonly ok: boolean;
  readonly summary: string;
  readonly restoredCount?: number;
  readonly removedCount?: number;
  readonly error?: string;
}

export type HeadlessControlAction =
  | 'steer_enqueue'
  | 'steer_clear'
  | 'post_comment'
  | 'force_settle';

export interface HeadlessControlActionResult {
  readonly ok: boolean;
  readonly summary: string;
  readonly error?: string;
}

// ============================================================================
// Git Worktree Isolation & Safe Merge-Back Port (Phase 6B)
// ============================================================================

export type WorktreeMergeStrategy = 'merge_no_ff' | 'squash';
export type WorktreeActionKind = 'create' | 'inspect' | 'merge_back' | 'remove';

export interface WorktreeCreateInput {
  readonly repoRoot: string;
  readonly baseRef?: string;
  readonly branchSlug: string;
  readonly targetDir?: string;
}

export interface WorktreeInspectInput {
  readonly worktreePath: string;
  readonly baseRef?: string;
}

export interface WorktreeMergeBackInput {
  readonly mainRepoRoot: string;
  readonly worktreePath: string;
  readonly branch: string;
  readonly strategy?: WorktreeMergeStrategy;
}

export interface WorktreeRemoveInput {
  readonly mainRepoRoot: string;
  readonly worktreePath: string;
  readonly deleteBranch?: boolean;
  readonly force?: boolean;
}

export interface WorktreeDiffSummary {
  readonly worktreePath: string;
  readonly branch?: string;
  readonly baseRef: string;
  readonly aheadCommitCount: number;
  readonly dirtyFileCount: number;
  readonly changedFiles: readonly string[];
  readonly addedLines: number;
  readonly removedLines: number;
}

export interface WorktreeActionResult {
  readonly action: WorktreeActionKind;
  readonly ok: boolean;
  readonly summary: string;
  readonly worktreePath?: string;
  readonly mainRepoRoot?: string;
  readonly branch?: string;
  readonly checkpointRef?: string;
  readonly conflictFiles?: readonly string[];
  readonly diffSummary?: WorktreeDiffSummary;
  readonly error?: string;
}

export interface GitWorktreePort {
  createIsolatedWorktree(input: WorktreeCreateInput): Promise<WorktreeActionResult>;
  inspectWorktreeDiff(input: WorktreeInspectInput): Promise<WorktreeActionResult>;
  mergeWorktreeBack(input: WorktreeMergeBackInput): Promise<WorktreeActionResult>;
  removeWorktree(input: WorktreeRemoveInput): Promise<WorktreeActionResult>;
}

export interface IpcServerHandlers {
  readonly getSnapshot: () => readonly LiveSessionSnapshot[];
  readonly getWorkspaces?: () => readonly WorkspaceSummary[];
  readonly getNotch?: () => NotchPillState;
  readonly getUsageSummary?: () => LlmUsageSummary | undefined;
  readonly onLlmUsageAuditGet?: (req?: { readonly limit?: number }) => LlmUsageAuditSnapshot;
  readonly getPendingInteractions?: () => readonly InteractionRequest[];
  readonly getAssetCandidates?: () => readonly AssetCandidate[];
  readonly getAssetWorkbenchSnapshot?: () => AssetWorkbenchSnapshot | undefined;
  readonly getAgentSources?: () => readonly AgentSourceStatus[];
  readonly getHarnessWorkshop?: () => HarnessWorkshopSnapshot | undefined;
  readonly getCostAuditSnapshot?: () => CostAuditSnapshot | undefined;
  readonly getManagedArtifacts?: () => ManagedArtifactsSnapshot | undefined;
  readonly getLlmConfig?: () => LlmConfigSnapshot | undefined;
  readonly onBeacon: (event: BeaconEvent) => RuntimeGuardrailHint | undefined | void;
  readonly onRequestDiagnose?: (sessionId: string, episodeId?: string, turnId?: string) => Promise<void>;
  readonly onAssetDecision?: (decision: AssetDecisionRequest) => Promise<AssetDecisionResult> | AssetDecisionResult;
  readonly onAssetAiReview?: (req: {
    readonly candidateId: string;
    readonly force?: boolean;
  }) => Promise<{ readonly ok: boolean; readonly review?: AssetAiReview; readonly error?: string }>;
  readonly onAssetAiRefine?: (req: {
    readonly candidateId: string;
    readonly instruction: string;
    readonly currentTitle?: string;
    readonly currentDraft?: string;
    readonly currentExportKind?: AssetExportKind;
  }) => Promise<{ readonly ok: boolean; readonly review?: AssetAiReview; readonly error?: string }>;
  readonly onSourceControl?: (control: SourceControlAction) => Promise<SourceControlResult> | SourceControlResult;
  readonly onClientFocusState?: (state: ClientFocusState) => void;
  readonly onHostPresenceUpdate?: (state: {
    readonly isSleeping: boolean;
    readonly isScreenLocked: boolean;
    readonly isLowPowerMode: boolean;
    readonly isOnBattery: boolean;
  }) => void;
  readonly onCacheKeepaliveSessionToggle?: (req: {
    readonly sessionId: string;
    readonly paused: boolean;
  }) => void;
  readonly onFocusFilterUpdate?: (filter: {
    readonly focusMineOnly: boolean;
    readonly claimedKeys?: readonly string[];
    readonly identityAliases?: readonly string[];
  }) => void;
  readonly onHarnessWorkshopRefresh?: (options?: { readonly days?: number }) => Promise<void> | void;
  readonly onCostAuditRefresh?: (days?: number, sync?: boolean) => void | Promise<void>;
  readonly onClientSubscribed?: () => void;
  readonly onWorkspaceDisplayConfig?: (config: {
    readonly idleRetentionMinutes?: number;
    readonly maxWorkspaces?: number;
    readonly pinnedWorkspaceIds?: readonly string[];
  }) => void;
  readonly onClearCompletedWorkspaces?: () => void;
  readonly onRuntimeGuardrailConfig?: (
    enabled: boolean,
    extra?: {
      readonly headlessGitGuardEnabled?: boolean;
      readonly skipRuntimeHintsUpdate?: boolean;
      /** @deprecated 「重复通读大文件」护栏已正式退场，保留字段仅用于向后兼容。 */
      readonly preventRepeatLargeReadEnabled?: boolean;
      readonly preventRunawayCommandEnabled?: boolean;
      readonly preventInteractiveHangEnabled?: boolean;
      readonly secretGuardEnabled?: boolean;
      readonly coldCacheAlertEnabled?: boolean;
      readonly cacheKeepaliveEnabled?: boolean;
      readonly cacheKeepaliveMaxPings?: number;
      readonly cacheKeepalivePauseOnBattery?: boolean;
      readonly cacheKeepaliveMinContextTokens?: number;
      readonly agyIslandQuestionReplyEnabled?: boolean;
      readonly steeringAutonomyMode?: 'observe' | 'assist' | 'autopilot';
      readonly immuneRuleModes?: Partial<ImmuneRuleModeMap> & {
        readonly shadow_code_redline_stop?: 'shadow' | 'soft_block';
      };
      readonly trustedProjects?: readonly string[];
      readonly dangerousCommandExcludeProjects?: readonly string[];
      readonly gitPushAndReleaseGuardEnabled?: boolean;
      readonly gitPushAndReleaseExcludeProjects?: readonly string[];
    },
  ) => void;
  readonly onDangerousCommandGuardConfig?: (enabled: boolean) => void;
  readonly onManagedArtifactsRefresh?: () => Promise<void> | void;
  readonly onManagedArtifactsUninstall?: (req: {
    readonly artifactId?: string;
    readonly category?: ManagedArtifactCategory;
    readonly mode?: ArtifactUninstallMode;
  }) => Promise<ArtifactUninstallResult>;
  readonly onManagedArtifactsMigrate?: () => Promise<LegacyMigrationResult>;
  readonly onLlmConfigRefresh?: () => Promise<LlmConfigSnapshot> | LlmConfigSnapshot;
  readonly onLlmConfigSave?: (
    req: LlmConfigSaveRequest,
  ) => Promise<LlmConfigSaveResult> | LlmConfigSaveResult;
  readonly onLlmConfigTest?: (req: LlmConfigTestRequest) => Promise<LlmConnectivityTestResult>;
  /**
   * Called when a hook/extension opens a blocking interaction_request.
   * Resolves with the user's InteractionResponse (or `fallback_native` on timeout/no-UI).
   */
  readonly onInteractionRequest?: (
    request: InteractionRequest,
    context: { readonly hasSubscribers: boolean },
  ) => Promise<InteractionResponse>;
  /** Called when a subscribed UI client submits an interaction_response. */
  readonly onInteractionResponse?: (response: InteractionResponse) => void;
  readonly getApprovalAudit?: () => ApprovalAuditSnapshot;
  readonly onApprovalAuditRefresh?: () => ApprovalAuditSnapshot | Promise<ApprovalAuditSnapshot>;
  readonly onRevokeAlwaysAllowRule?: (payload: {
    readonly sessionId?: string;
    readonly ruleKey?: string;
    readonly clearAll?: boolean;
  }) => ApprovalAuditSnapshot | Promise<ApprovalAuditSnapshot>;
  readonly onRollbackWaveCheckpoint?: (req: {
    readonly requestId: string;
    readonly cwd: string;
    readonly waveId: string;
    readonly checkpointId?: string;
    readonly filePaths?: readonly string[];
    readonly reason?: string;
  }) => Promise<WaveCheckpointActionResult> | WaveCheckpointActionResult;
  readonly onUndoWaveRollback?: (req: {
    readonly requestId: string;
    readonly cwd: string;
    readonly waveId: string;
    readonly checkpointId?: string;
  }) => Promise<WaveCheckpointActionResult> | WaveCheckpointActionResult;
  readonly onPolicyRuleUpsert?: (payload: {
    readonly scope: 'global' | 'private_project';
    readonly cwd?: string;
    readonly ruleId?: string;
    readonly pattern: string;
    readonly action: 'deny' | 'confirm' | 'allow';
    readonly reason: string;
    readonly enabled?: boolean;
    readonly excludeProjects?: readonly string[];
  }) => PolicyRuleMutationResult | Promise<PolicyRuleMutationResult>;
  readonly onPolicyRuleDelete?: (payload: {
    readonly filePath: string;
    readonly ruleId: string;
  }) => PolicyRuleMutationResult | Promise<PolicyRuleMutationResult>;
  readonly onPolicyCodeRuleUpsert?: (payload: {
    readonly scope: 'global' | 'private_project';
    readonly cwd?: string;
    readonly ruleId?: string;
    readonly files: readonly string[];
    readonly exclude?: readonly string[];
    readonly forbidPattern?: string;
    readonly forbidImportsFrom?: readonly string[];
    readonly commentPolicy?: {
      readonly mode: 'off' | 'structured_only';
      readonly allowUrls?: boolean;
      readonly allowIssueRefs?: boolean;
      readonly issueRefPattern?: string;
      readonly allowLanguageDocLinks?: boolean;
      readonly allowDocstrings?: boolean;
      readonly scope?: 'added_lines_only' | 'whole_file';
    };
    readonly protectPath?: boolean;
    readonly ignoreCommentLines?: boolean;
    readonly severity: 'red' | 'amber';
    readonly reason: string;
    readonly fixHint?: string;
    readonly enabled?: boolean;
    readonly excludeProjects?: readonly string[];
  }) => PolicyRuleMutationResult | Promise<PolicyRuleMutationResult>;
  readonly onPolicyCodeRuleDelete?: (payload: {
    readonly filePath: string;
    readonly ruleId: string;
  }) => PolicyRuleMutationResult | Promise<PolicyRuleMutationResult>;
  readonly onPolicyDeliveryContractUpsert?: (payload: {
    readonly scope: 'global' | 'private_project';
    readonly cwd?: string;
    readonly ruleId?: string;
    readonly whenModified: readonly string[];
    readonly exclude?: readonly string[];
    readonly requireVerify: readonly string[];
    readonly label: string;
    readonly verifyHint: string;
    readonly enabled?: boolean;
    readonly excludeProjects?: readonly string[];
  }) => PolicyRuleMutationResult | Promise<PolicyRuleMutationResult>;
  readonly onPolicyDeliveryContractDelete?: (payload: {
    readonly filePath: string;
    readonly ruleId: string;
  }) => PolicyRuleMutationResult | Promise<PolicyRuleMutationResult>;
  readonly onRecordLiveCorrection?: (
    payload: LiveCorrectionEventInput,
  ) => void | Promise<void>;
  readonly onHeadlessSteerEnqueue?: (req: {
    readonly requestId: string;
    readonly cwd: string;
    readonly sessionId?: string;
    readonly mode: HeadlessSteeringMode;
    readonly message: string;
    readonly attachments?: readonly string[];
    readonly terminateStalledProcess?: boolean;
  }) => Promise<HeadlessControlActionResult> | HeadlessControlActionResult;
  readonly onHeadlessSteerClear?: (req: {
    readonly requestId: string;
    readonly cwd: string;
    readonly sessionId?: string;
  }) => Promise<HeadlessControlActionResult> | HeadlessControlActionResult;
  readonly onSessionForceSettle?: (req: {
    readonly requestId: string;
    readonly cwd: string;
    readonly sessionId?: string;
    readonly reason?: string;
  }) => Promise<HeadlessControlActionResult> | HeadlessControlActionResult;
  readonly onOrchestratorPostComment?: (req: {
    readonly requestId: string;
    readonly provider: string;
    readonly issueId: string;
    readonly cwd?: string;
    readonly content: string;
    readonly attachments?: readonly string[];
  }) => Promise<HeadlessControlActionResult> | HeadlessControlActionResult;
  readonly onNotifyConfigGet?: () => {
    readonly config: RemoteNotifyConfig;
    readonly presenceState?: UserPresenceState;
  };
  readonly onNotifyConfigUpdate?: (config: RemoteNotifyConfig) => {
    readonly ok: boolean;
    readonly config?: RemoteNotifyConfig;
    readonly presenceState?: UserPresenceState;
    readonly error?: string;
  };
  readonly onNotifyTest?: (channelId?: string) => Promise<{
    readonly ok: boolean;
    readonly summary: string;
    readonly results?: readonly OutboundChannelDispatchResult[];
  }>;
  readonly onWorktreeCreate?: (input: WorktreeCreateInput) => Promise<WorktreeActionResult>;
  readonly onWorktreeInspect?: (input: WorktreeInspectInput) => Promise<WorktreeActionResult>;
  readonly onWorktreeMergeBack?: (input: WorktreeMergeBackInput) => Promise<WorktreeActionResult>;
  readonly onWorktreeRemove?: (input: WorktreeRemoveInput) => Promise<WorktreeActionResult>;
  readonly onDistillPolicyUpdate?: (
    patch: Partial<DistillPolicyConfig>,
  ) => Promise<AssetWorkbenchSnapshot | undefined> | AssetWorkbenchSnapshot | undefined;
  readonly onDistillScanNow?: (req: {
    readonly includeSemanticJudge?: boolean;
  }) =>
    | Promise<
        | AssetWorkbenchSnapshot
        | {
            readonly ok?: boolean;
            readonly message?: string;
            readonly snapshot?: AssetWorkbenchSnapshot;
          }
        | undefined
      >
    | AssetWorkbenchSnapshot
    | {
        readonly ok?: boolean;
        readonly message?: string;
        readonly snapshot?: AssetWorkbenchSnapshot;
      }
    | undefined;
  readonly onDistillRescueRejected?: (fingerprint: string) =>
    | Promise<{
        readonly ok: boolean;
        readonly message?: string;
        readonly snapshot?: AssetWorkbenchSnapshot;
      }>
    | {
        readonly ok: boolean;
        readonly message?: string;
        readonly snapshot?: AssetWorkbenchSnapshot;
      };
  readonly onDistillDisableAsset?: (req: {
    readonly assetId: string;
  }) =>
    | Promise<{
        readonly ok: boolean;
        readonly message?: string;
        readonly snapshot?: AssetWorkbenchSnapshot;
      }>
    | {
        readonly ok: boolean;
        readonly message?: string;
        readonly snapshot?: AssetWorkbenchSnapshot;
      };
  readonly onDistillPromoteAssetGlobal?: (req: {
    readonly assetId: string;
  }) =>
    | Promise<{
        readonly ok: boolean;
        readonly message: string;
        readonly snapshot?: AssetWorkbenchSnapshot;
      }>
    | {
        readonly ok: boolean;
        readonly message: string;
        readonly snapshot?: AssetWorkbenchSnapshot;
      };
  readonly onDistillDemoteAssetProject?: (req: {
    readonly assetId: string;
  }) =>
    | Promise<{
        readonly ok: boolean;
        readonly message: string;
        readonly snapshot?: AssetWorkbenchSnapshot;
      }>
    | {
        readonly ok: boolean;
        readonly message: string;
        readonly snapshot?: AssetWorkbenchSnapshot;
      };
  readonly onDistillEvolveSkill?: (req: {
    readonly assetId: string;
    readonly action: 'escalate_l3_gate' | 'revoke_l3_gate';
  }) =>
    | Promise<{
        readonly ok: boolean;
        readonly message: string;
        readonly newAssetId?: string;
        readonly snapshot?: AssetWorkbenchSnapshot;
      }>
    | {
        readonly ok: boolean;
        readonly message: string;
        readonly newAssetId?: string;
        readonly snapshot?: AssetWorkbenchSnapshot;
      };
  readonly onDismissMigrationNotice?: () =>
    | Promise<AssetWorkbenchSnapshot | undefined>
    | AssetWorkbenchSnapshot
    | undefined;
  readonly onLiveDistillAction?: (req: {
    readonly promptId: string;
    readonly action: 'promote' | 'dismiss';
    readonly dismissReason?: AssetDismissReason;
  }) => Promise<AssetDecisionResult> | AssetDecisionResult;
  readonly onDistillMarkSeen?: (req: {
    readonly candidateIds?: readonly string[];
  }) => Promise<AssetWorkbenchSnapshot | undefined> | AssetWorkbenchSnapshot | undefined;
  readonly onLegacyAuditAction?: (req: {
    readonly assetId: string;
    readonly code: LegacyAssetAuditCode;
    readonly action: 'keep' | 'narrow';
    readonly narrowPattern?: string;
  }) =>
    | Promise<{
        readonly ok: boolean;
        readonly message: string;
        readonly snapshot?: AssetWorkbenchSnapshot;
      }>
    | {
        readonly ok: boolean;
        readonly message: string;
        readonly snapshot?: AssetWorkbenchSnapshot;
      };
  readonly getProjectRetrospective?: () => ProjectRetrospectiveSnapshot | undefined;
  readonly onRetrospectiveList?: () =>
    | Promise<ProjectRetrospectiveSnapshot>
    | ProjectRetrospectiveSnapshot;
  readonly onRetrospectiveRun?: (req: {
    readonly projectKey: string;
    readonly force?: boolean;
  }) => Promise<{
    readonly ok: boolean;
    readonly message: string;
    readonly snapshot: ProjectRetrospectiveSnapshot;
  }>;
  readonly onRetrospectiveDecideItem?: (req: {
    readonly projectKey: string;
    readonly itemId: string;
    readonly action: RetrospectiveItemDecisionAction;
  }) => Promise<RetrospectiveDecisionResult> | RetrospectiveDecisionResult;
  readonly onImmuneTraceGet?: (req: {
    readonly traceId: string;
  }) => Promise<ImmuneTraceRecord | undefined> | ImmuneTraceRecord | undefined;
  readonly onImmuneTraceFeedback?: (req: {
    readonly traceId: string;
    readonly feedback: ImmuneUserFeedback;
    readonly note?: string;
  }) =>
    | Promise<{ readonly ok: boolean; readonly message: string }>
    | { readonly ok: boolean; readonly message: string };
  readonly onChecklistWaive?: (req: {
    readonly sessionId: string;
    readonly waveId?: string;
    readonly itemIds?: readonly string[];
    readonly waiveAll?: boolean;
    readonly note?: string;
  }) =>
    | Promise<{ readonly ok: boolean; readonly waivedCount: number; readonly message: string }>
    | { readonly ok: boolean; readonly waivedCount: number; readonly message: string };
  readonly onBtwAsk?: (
    req: {
      readonly requestId: string;
      readonly waveId: string;
      readonly sessionId: string;
      readonly question: string;
      readonly history?: readonly BtwEphemeralTurnDto[];
    },
    responder: BtwAskResponder,
  ) => void;
  readonly onBtwAskCancel?: (req: {
    readonly requestId: string;
    readonly waveId?: string;
  }) => void;
  readonly onImmuneAuditSummary?: (req: {
    readonly sinceDays?: number;
  }) => Promise<ImmuneAuditSummarySnapshot> | ImmuneAuditSummarySnapshot;
  readonly onContextAblationScan?: (req: {
    readonly windowDays?: number;
  }) => Promise<ContextAblationSnapshot> | ContextAblationSnapshot;
  readonly onContextAblationArchive?: (req: {
    readonly assetId: string;
  }) => Promise<ContextAblationActionResult> | ContextAblationActionResult;
  readonly onContextAblationRestore?: (req: {
    readonly assetId: string;
  }) => Promise<ContextAblationActionResult> | ContextAblationActionResult;
  readonly onHygieneSessionAudit?: (req: {
    readonly sinceDays?: number;
  }) => Promise<SessionHygieneAuditSnapshot> | SessionHygieneAuditSnapshot;
  readonly onHygieneSnooze?: (req: {
    readonly sessionId: string;
    readonly mode: HygieneSnoozeMode;
    readonly turns?: number;
    readonly durationMs?: number;
    readonly contextFillRatio?: number;
    readonly traceId?: string;
  }) =>
    | Promise<{ readonly ok: boolean; readonly error?: string }>
    | { readonly ok: boolean; readonly error?: string };
  readonly onFlightTimelineList?: (req: {
    readonly cwd: string;
    readonly waveId?: string;
    readonly sessionId?: string;
    readonly limit?: number;
  }) => Promise<FlightTimelineSnapshot> | FlightTimelineSnapshot;
  readonly onFlightAnchorDiff?: (req: {
    readonly cwd: string;
    readonly checkpointId: string;
    readonly compareToCheckpointId?: string;
  }) => Promise<FlightAnchorDiffResult> | FlightAnchorDiffResult;
  readonly onFlightRollbackAnchor?: (req: {
    readonly cwd: string;
    readonly checkpointId: string;
    readonly waveId?: string;
    readonly filePaths?: readonly string[];
    readonly reason?: string;
    readonly allowPeerOverlap?: boolean;
  }) =>
    | Promise<{
        readonly result: WaveCheckpointRollbackResult;
        readonly timeline?: FlightTimelineSnapshot;
      }>
    | {
        readonly result: WaveCheckpointRollbackResult;
        readonly timeline?: FlightTimelineSnapshot;
      };
  readonly getContextPolicySnapshot?: () => ContextPolicySnapshot | undefined;
  readonly onContextPolicyGet?: () => Promise<ContextPolicySnapshot> | ContextPolicySnapshot;
  readonly onContextPolicyUpdate?: (req: {
    readonly target: 'headless_default' | 'agent';
    readonly sourceId?: ManagedAgentSourceId;
    readonly preset: ContextCompactPresetId;
    readonly forceTakeover?: boolean;
  }) => Promise<ContextPolicySnapshot> | ContextPolicySnapshot;
  readonly onContextPolicyResetAgent?: (req: {
    readonly sourceId: ManagedAgentSourceId;
  }) => Promise<ContextPolicySnapshot> | ContextPolicySnapshot;
  readonly onContextPolicyAdoptExternal?: (req: {
    readonly sourceId: ManagedAgentSourceId;
  }) => Promise<ContextPolicySnapshot> | ContextPolicySnapshot;
  readonly getAutoCompactAuditSnapshot?: (options?: {
    readonly windowDays?: number;
    readonly limit?: number;
  }) => AutoCompactAuditSnapshot;
  readonly onAutoCompactAuditGet?: (options?: {
    readonly windowDays?: number;
    readonly limit?: number;
  }) => Promise<AutoCompactAuditSnapshot> | AutoCompactAuditSnapshot;
  readonly onAutoCompactAuditClear?: () =>
    | Promise<AutoCompactAuditSnapshot | void>
    | AutoCompactAuditSnapshot
    | void;
  readonly getCacheKeepaliveAuditSnapshot?: (options?: {
    readonly windowDays?: number;
    readonly limit?: number;
  }) => CacheKeepaliveAuditSnapshot;
  readonly onCacheKeepaliveAuditGet?: (options?: {
    readonly windowDays?: number;
    readonly limit?: number;
  }) => Promise<CacheKeepaliveAuditSnapshot> | CacheKeepaliveAuditSnapshot;
  readonly onCacheKeepaliveAuditClear?: () =>
    | Promise<CacheKeepaliveAuditSnapshot | void>
    | CacheKeepaliveAuditSnapshot
    | void;
  readonly onCacheKeepaliveSidecarInstall?: (options: {
    readonly uninstall?: boolean;
  }) => Promise<{
    readonly ok: boolean;
    readonly message: string;
    readonly snapshot: CacheKeepaliveAuditSnapshot;
  }>;
  readonly getOtlpReceiverStatus?: () => OtlpReceiverStatus | undefined;
  readonly onOtlpReceiverGet?: () => Promise<OtlpReceiverStatus> | OtlpReceiverStatus;
  readonly onOtlpReceiverConfig?: (
    patch: OtlpReceiverConfigPatch,
  ) => Promise<OtlpReceiverStatus> | OtlpReceiverStatus;
  readonly onOtlpToolControl?: (
    req: OtlpToolControlRequest,
  ) => Promise<OtlpReceiverStatus> | OtlpReceiverStatus;
  readonly getLocalHooksSnapshot?: () => LocalHooksSnapshot | undefined;
  readonly onLocalHooksRefresh?: () => Promise<LocalHooksSnapshot> | LocalHooksSnapshot;
  readonly onLocalHooksMutate?: (req: {
    readonly hookId: string;
    readonly action: LocalHookMutationAction;
  }) => Promise<LocalHookMutationResult> | LocalHookMutationResult;
  readonly onCommandSloSuppress?: (req: {
    readonly sessionId?: string;
    readonly commandKey: string;
    readonly projectCwd?: string;
    readonly mode: CommandSloSuppressMode;
    readonly durationMs?: number;
  }) =>
    | Promise<{
        readonly ok: boolean;
        readonly config: CommandSloConfigSnapshot;
        readonly error?: string;
      }>
    | {
        readonly ok: boolean;
        readonly config: CommandSloConfigSnapshot;
        readonly error?: string;
      };
  readonly onCommandSloConfigGet?: () =>
    | Promise<CommandSloConfigSnapshot>
    | CommandSloConfigSnapshot;
  readonly onCommandSloSetSensitivity?: (
    sensitivity: CommandStallSensitivity,
  ) =>
    | Promise<{
        readonly ok: boolean;
        readonly config: CommandSloConfigSnapshot;
        readonly error?: string;
      }>
    | {
        readonly ok: boolean;
        readonly config: CommandSloConfigSnapshot;
        readonly error?: string;
      };
  readonly onCommandSloRemoveOverride?: (req: {
    readonly key?: string;
    readonly clearAll?: boolean;
  }) =>
    | Promise<{
        readonly ok: boolean;
        readonly config: CommandSloConfigSnapshot;
        readonly error?: string;
      }>
    | {
        readonly ok: boolean;
        readonly config: CommandSloConfigSnapshot;
        readonly error?: string;
      };
}

export interface CommandSloOverridesStorePort {
  getSensitivity(): CommandStallSensitivity;
  setSensitivity(sensitivity: CommandStallSensitivity): CommandSloConfigSnapshot;
  listOverrides(nowMs?: number): readonly CommandSloOverrideEntry[];
  getSnapshot(nowMs?: number): CommandSloConfigSnapshot;
  muteCall(callKey: string): void;
  isCallMuted(callKey: string): boolean;
  suppressCommand(input: {
    readonly projectKey: string;
    readonly commandKey: string;
    readonly mode: 'snooze_24h' | 'whitelist_project';
    readonly durationMs?: number;
    readonly nowMs?: number;
  }): CommandSloConfigSnapshot;
  removeOverride(key: string): CommandSloConfigSnapshot;
  clearAllOverrides(): CommandSloConfigSnapshot;
  isSuppressed(input: {
    readonly projectKey?: string;
    readonly commandKey: string;
    readonly callKey?: string;
    readonly nowMs?: number;
  }): boolean;
}

export type HygieneSnoozeMode = 'session' | 'false_positive' | 'cooldown' | 'clear';

export interface HygieneSnoozeStorePort {
  get(sessionId: string): SessionHygieneSuppressionInput | undefined;
  getMap(): ReadonlyMap<string, SessionHygieneSuppressionInput>;
  setSnooze(
    sessionId: string,
    input: Omit<SessionHygieneSuppressionInput, 'suppressedAt'> & {
      readonly suppressedAt?: number;
    },
  ): SessionHygieneSuppressionInput;
  recordCompletionPeekShown(
    sessionId: string,
    context?: {
      readonly turnCount?: number;
      readonly compactionCount?: number;
      readonly contextFillRatio?: number;
    },
  ): SessionHygieneSuppressionInput;
  clear(sessionId: string): boolean;
}

export interface IpcServerPort {
  readonly socketPath: string;
  start(handlers: IpcServerHandlers): Promise<void>;
  broadcast(message: IpcServerMessage): void;
  stop(): Promise<void>;
}

// ============================================================================
// OpenTelemetry GenAI Event Contract & Local Loopback OTLP Receiver Port (M9.1)
// ============================================================================

/** Default dedicated loopback port for Vigil OTLP/HTTP receiver (avoids colliding with standard 4318 collectors). */
export const DEFAULT_OTLP_PORT = 12138;

export type OtlpReceiverState = 'listening' | 'disabled' | 'port_conflict' | 'error';

export interface OtlpAgentActivity {
  readonly agentId: string;
  readonly displayName: string;
  readonly eventCount: number;
  readonly sessionCount: number;
  readonly lastSeenAt: number;
}

export interface OtlpReceiverConfigPatch {
  readonly enabled?: boolean;
  readonly port?: number;
}

export type OtlpToolId =
  | 'qwen-code'
  | 'opencode'
  | 'goose'
  | 'kilo-code'
  | 'codebuddy'
  | 'factory-droid';

export const OTLP_TOOL_IDS: readonly OtlpToolId[] = [
  'qwen-code',
  'opencode',
  'goose',
  'kilo-code',
  'codebuddy',
  'factory-droid',
] as const;

export type OtlpToolIntegrationMechanism = 'config_file' | 'shell_wrapper';

export interface OtlpToolIntegrationStatus {
  readonly toolId: OtlpToolId;
  readonly displayName: string;
  readonly detectedOnDisk: boolean;
  readonly installed: boolean;
  readonly mechanism: OtlpToolIntegrationMechanism;
  readonly configPath: string;
  readonly configuredEndpoint?: string;
  readonly externalEndpoint?: string;
  readonly needsPortSync?: boolean;
  readonly restartHint?: string;
}

export type OtlpToolControlAction = 'install' | 'uninstall';

export interface OtlpToolControlRequest {
  readonly toolId: OtlpToolId;
  readonly action: OtlpToolControlAction;
}

export interface OtlpToolIntegrationPort {
  inspectAll(currentEndpoint: string): readonly OtlpToolIntegrationStatus[];
  install(
    toolId: OtlpToolId,
    endpoint: string,
  ): Promise<readonly OtlpToolIntegrationStatus[]>;
  uninstall(
    toolId: OtlpToolId,
    currentEndpoint: string,
  ): Promise<readonly OtlpToolIntegrationStatus[]>;
  syncInstalledEndpoints(
    newEndpoint: string,
  ): Promise<readonly OtlpToolIntegrationStatus[]>;
}

export interface OtlpReceiverStatus {
  readonly enabled: boolean;
  readonly state: OtlpReceiverState;
  readonly host: string;
  readonly port: number;
  readonly boundPort?: number;
  readonly endpoint: string;
  readonly protocols: readonly string[];
  readonly acceptedRequests: number;
  readonly processedEvents: number;
  readonly deduplicatedBatches: number;
  readonly lastEventAt?: number;
  readonly activeAgents: readonly OtlpAgentActivity[];
  readonly integrations?: readonly OtlpToolIntegrationStatus[];
  readonly errorMessage?: string;
}

export interface OtlpReceiverPort extends LiveIngestionPort {
  getStatus(): OtlpReceiverStatus;
  reconfigure(patch: OtlpReceiverConfigPatch): Promise<OtlpReceiverStatus>;
  recordDeduplicatedBatch(): void;
}

export type NormalizedAgentEventName =
  | 'gen_ai.session.start'
  | 'gen_ai.user.prompt'
  | 'gen_ai.tool.call'
  | 'gen_ai.tool.result'
  | 'gen_ai.turn.finish'
  | (string & {});

export type NormalizedAgentAttributeValue = string | number | boolean | readonly string[];

/**
 * Reserved OpenTelemetry `gen_ai.*` aligned event contract for future OTLP ingestion.
 *
 * Mapping to Vigil Layer-1 `FactEvent` (see `docs/OTEL_EVENT_CONTRACT.md`):
 * - `gen_ai.session.start` -> `SessionMetaFact` (`kind: 'session_meta'`)
 * - `gen_ai.user.prompt`   -> `UserPromptFact` (`kind: 'user_prompt'`)
 * - `gen_ai.tool.call`     -> `ActionStartedFact` (`kind: 'action_started'`)
 * - `gen_ai.tool.result`   -> `ActionFinishedFact` (`kind: 'action_finished'`)
 * - `gen_ai.turn.finish`   -> `AssistantNoteFact` / `LifecycleFact`
 */
export interface NormalizedAgentEvent {
  readonly schemaVersion: '1.0';
  readonly eventName: NormalizedAgentEventName;
  readonly agentId: ManagedAgentSourceId | (string & {});
  readonly sessionId: string;
  readonly timestampMs: number;
  readonly traceId?: string;
  readonly spanId?: string;
  readonly parentSpanId?: string;
  readonly attributes: Readonly<Record<string, NormalizedAgentAttributeValue>>;
}
