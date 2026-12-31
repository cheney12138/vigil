import type {
  AssetAiReview,
  AssetCandidate,
  AssetDecisionRequest,
  AssetDecisionResult,
  AssetDismissReason,
  AssetExportKind,
  AssetWorkbenchSnapshot,
  CommandBaselineStats,
  ContextAblationActionResult,
  ContextAblationSnapshot,
  DiscoveredSession,
  DistillPolicyConfig,
  FactEvent,
  FlightAnchorDiffResult,
  FlightAnchorDiffSummary,
  FlightAnchorFactRange,
  FlightAnchorKind,
  FlightAnchorTopologySummary,
  ImmuneCounterfactualResult,
  ImmuneRuleAuditStats,
  ImmuneTraceQueryOptions,
  ImmuneTraceRecord,
  ImmuneUserFeedback,
  L2DiagnosisRequest,
  LocalHookMutationAction,
  LocalHookMutationResult,
  LocalHooksSnapshot,
  ProcessProbeResult,
  ProcessProbeSample,
  ProjectCausalDossier,
  ProjectRetrospectiveReport,
  ProjectRetrospectiveSnapshot,
  SemanticAnnotation,
  SemanticVerdictInput,
  SessionProjection,
  SignalAtom,
  WorkspaceGroundTruth,
} from '../domain/types.js';

export interface IngestedSessionData {
  readonly sessionId: string;
  readonly cwd: string;
  readonly agentType: string;
  readonly events: readonly FactEvent[];
  readonly warnings: readonly string[];
}

/**
 * Inbound Port: Normalizes any external Agent log/stream into canonical FactEvents.
 */
export interface EventIngestionPort {
  readonly agentType: string;
  ingestFromSource(sourcePath: string): Promise<IngestedSessionData>;
  discoverSessions?(options?: { limit?: number }): Promise<readonly DiscoveredSession[]>;
}

/**
 * Outbound Port: Optional probabilistic semantic diagnoser (L2).
 * Must return structured annotations grounded in FactEvent IDs.
 */
export interface SemanticDiagnoserPort {
  readonly name: string;
  diagnose(request: L2DiagnosisRequest): Promise<SemanticAnnotation>;
}

/**
 * Outbound Port: Read-only ground-truth inspector for real workspace state (e.g. git status/diff).
 */
export interface GroundTruthPort {
  inspect(cwd: string): Promise<WorkspaceGroundTruth>;
}

/**
 * Core Domain Port: Deterministic session ledger & projection engine.
 */
export interface SessionEnginePort {
  append(event: FactEvent): void;
  appendAll(events: readonly FactEvent[]): void;
  attachAnnotation(annotation: SemanticAnnotation): SemanticAnnotation;
  getProjection(): SessionProjection;
  getFactById(factId: string): FactEvent | undefined;
}

import type { LlmUsageAuditSnapshot, LlmUsageRecord, LlmUsageSummary } from './live.js';

/**
 * Outbound Port: Persistent local cache for L2 semantic annotations.
 * Keyed by deterministic content fingerprints so restarts trigger zero duplicate LLM calls.
 */
export interface SemanticCachePort {
  get(cacheKey: string): SemanticAnnotation | undefined;
  set(cacheKey: string, annotation: SemanticAnnotation): void;
  flush?(): Promise<void>;
}

/**
 * Outbound Port: Append-only audit ledger and live aggregator for LLM token & cache usage.
 */
export interface UsageLedgerPort {
  record(entry: LlmUsageRecord): void;
  getSummary(): LlmUsageSummary;
  getAuditSnapshot?(options?: { readonly limit?: number; readonly nowMs?: number }): LlmUsageAuditSnapshot;
}

/**
 * Outbound Port: Read-only historical command duration P50/P95 baseline loader
 * (e.g. from SmartFlow ~/.smartflow/trace.db).
 */
export interface CommandBaselinesPort {
  loadBaselines(): ReadonlyMap<string, CommandBaselineStats>;
}

/**
 * Outbound Port: On-demand lightweight OS process probe triggered ONLY when a
 * running command exceeds its dynamic SLO threshold (never polls in steady state).
 */
export interface ProcessProbePort {
  probeCommand(input: {
    readonly command: string;
    readonly commandKey: string;
    readonly cwd?: string;
    readonly hostPid?: number;
    readonly previousSample?: ProcessProbeSample;
    readonly nowMs?: number;
  }): Promise<ProcessProbeResult>;
}

/**
 * Outbound Port: Append-only flight-recorder trace for AgentPulse/Vigil itself
 * (crash post-mortems, watchdog decisions, policy blocks, delivery verdicts).
 */
export interface TraceRecorderPort {
  record(event: string, data?: Readonly<Record<string, unknown>>): void;
}

export interface AssetReviewContext {
  readonly candidate: AssetCandidate;
  readonly sourceDigest: string;
  readonly existingRulesExcerpt: string;
  readonly recentDismissedHints?: readonly string[];
}

export interface AssetAiReviewInput {
  readonly context: AssetReviewContext;
}

export interface AssetAiRefineInput {
  readonly context: AssetReviewContext;
  readonly instruction: string;
  readonly currentTitle?: string;
  readonly currentDraft?: string;
  readonly currentExportKind?: AssetExportKind;
  readonly previousReview?: AssetAiReview;
}

/**
 * Outbound Port: On-demand Layer 3 AI reviewer & refiner for asset candidates.
 */
export interface AssetReviewerPort {
  readonly modelId: string;
  reviewCandidate(input: AssetAiReviewInput): Promise<AssetAiReview>;
  refineCandidate(input: AssetAiRefineInput): Promise<AssetAiReview>;
}

/**
 * Outbound Port: SmartFlow cold-start & incremental asset candidate workbench
 * backed by ~/.smartflow/trace.db and safe idempotent workspace exporters.
 */
export interface AssetWorkbenchPort {
  listCandidates(): readonly AssetCandidate[];
  applyDecision(decision: AssetDecisionRequest): AssetDecisionResult;
  buildReviewContext?(candidateId: string): AssetReviewContext | undefined;
  saveAiReview?(candidateId: string, review: AssetAiReview): void;
  archiveAssetsForUninstalledArtifacts?(input: {
    readonly targetPaths?: readonly string[];
    readonly assetIds?: readonly string[];
    readonly purgeAllActive?: boolean;
  }): number;
  getWorkbenchSnapshot?(options?: {
    readonly hasLlmConfigured?: boolean;
    readonly nowMs?: number;
  }): AssetWorkbenchSnapshot;
  refreshSnapshotAfterMutation?(options?: {
    readonly hasLlmConfigured?: boolean;
    readonly nowMs?: number;
    readonly removedCandidateId?: string;
    readonly restoredAssetId?: string;
    readonly pruneCoveredSkills?: boolean;
    readonly refreshObservability?: boolean;
  }): AssetWorkbenchSnapshot;
  updateDistillPolicy?(patch: Partial<DistillPolicyConfig>): DistillPolicyConfig;
  rescueRejectedCandidate?(fingerprint: string): boolean;
  dismissMigrationNotice?(): void;
  handleLiveDistillAction?(input: {
    readonly promptId: string;
    readonly action: 'promote' | 'dismiss';
    readonly dismissReason?: AssetDismissReason;
  }): AssetDecisionResult;
  getPendingSemanticBatch?(): readonly SignalAtom[];
  applySemanticVerdict?(fingerprint: string, verdict: SemanticVerdictInput): void;
  needsV2MigrationScan?(): boolean;
  markV2MigrationCompleted?(stats: {
    readonly filteredCount: number;
    readonly preservedActiveCount: number;
  }): void;
  runV2MigrationScanIfNeeded?(): AssetWorkbenchSnapshot | undefined;
  disableActiveAsset?(assetId: string): { readonly ok: boolean; readonly message: string };
  promoteActiveAssetToGlobal?(assetId: string): { readonly ok: boolean; readonly message: string };
  demoteActiveAssetToProject?(assetId: string): { readonly ok: boolean; readonly message: string };
  reconcileDiskTruth?(): { readonly archivedAssetIds: readonly string[] };
  syncExternalPolicyRuleDeleted?(ruleId: string): {
    readonly affectedAssetIds: readonly string[];
    readonly snapshotChanged: boolean;
  };
  syncExternalPolicyRuleUpserted?(
    ruleId: string,
    patch?: {
      readonly pattern?: string;
      readonly action?: string;
      readonly enabled?: boolean;
    },
  ): {
    readonly affectedAssetIds: readonly string[];
    readonly snapshotChanged: boolean;
  };
  recordRetrospectiveDismissalNegativeSample?(params: {
    readonly projectKey: string;
    readonly title: string;
    readonly category: string;
    readonly pattern?: string;
  }): void;
}

/**
 * Outbound Port: Idle lightweight semantic judge for ambiguous correction atoms.
 */
export interface SemanticJudgePort {
  readonly modelId: string;
  judgeBatch(
    atoms: readonly SignalAtom[],
    options?: { readonly maxItems?: number; readonly manual?: boolean },
  ): Promise<ReadonlyMap<string, SemanticVerdictInput>>;
}

export interface WaveCheckpointCaptureOptions {
  readonly anchorKind?: FlightAnchorKind;
  readonly sessionId?: string;
  readonly label?: string;
  readonly factRange?: FlightAnchorFactRange;
  readonly topologySummary?: FlightAnchorTopologySummary;
  readonly dedupeUnchangedTree?: boolean;
}

export interface WaveCheckpointCaptureResult {
  readonly checkpointId: string;
  readonly waveId: string;
  readonly cwd: string;
  readonly repoRoot: string;
  readonly treeSha: string;
  readonly headCommit?: string;
  readonly capturedAt: number;
  readonly anchorKind?: FlightAnchorKind;
  readonly sessionId?: string;
  readonly label?: string;
  readonly noCodeDiff?: boolean;
  readonly diffFromPrev?: FlightAnchorDiffSummary;
  readonly skippedOversizedUntracked?: readonly string[];
}

export interface WaveCheckpointRollbackRequest {
  readonly checkpointId: string;
  readonly cwd: string;
  readonly filePaths: readonly string[];
}

export interface WaveCheckpointRollbackResult {
  readonly ok: boolean;
  readonly checkpointId: string;
  readonly restoredFiles: readonly string[];
  readonly removedNewFiles: readonly string[];
  readonly skippedIgnoredFiles?: readonly string[];
  readonly safetyCheckpointId?: string;
  readonly summary: string;
  readonly error?: string;
  readonly status?: 'ok' | 'blocked_by_peer_conflict' | 'error';
  readonly peerConflictPaths?: readonly string[];
  readonly safeRollbackPaths?: readonly string[];
  readonly bashUntrackedPaths?: readonly string[];
}

export interface WaveCheckpointPersistedSummary {
  readonly checkpointId: string;
  readonly waveId: string;
  readonly cwd: string;
  readonly capturedAt: number;
  readonly status: 'ready' | 'rolled_back';
  readonly rollbackFiles: readonly string[];
  readonly canUndoRollback: boolean;
  readonly lastActionAt?: number;
  readonly anchorKind?: FlightAnchorKind;
  readonly sessionId?: string;
  readonly label?: string;
  readonly treeSha?: string;
  readonly noCodeDiff?: boolean;
  readonly factRange?: FlightAnchorFactRange;
  readonly topologySummary?: FlightAnchorTopologySummary;
  readonly diffFromPrev?: FlightAnchorDiffSummary;
  readonly safetyCheckpointId?: string;
  readonly skippedOversizedUntracked?: readonly string[];
}

export interface WaveCheckpointPort {
  capture(
    cwd: string,
    waveId: string,
    options?: WaveCheckpointCaptureOptions,
  ): Promise<WaveCheckpointCaptureResult | null>;
  rollback(request: WaveCheckpointRollbackRequest): Promise<WaveCheckpointRollbackResult>;
  undoRollback(checkpointId: string, cwd: string): Promise<WaveCheckpointRollbackResult>;
  listForRepo?(cwd: string): Promise<readonly WaveCheckpointPersistedSummary[]>;
  diffFromAnchor?(
    cwd: string,
    checkpointId: string,
    options?: {
      readonly compareToCheckpointId?: string;
      readonly maxFiles?: number;
      readonly maxPatchChars?: number;
    },
  ): Promise<FlightAnchorDiffResult>;
  rollbackToAnchor?(
    cwd: string,
    checkpointId: string,
    options?: {
      readonly filePaths?: readonly string[];
      readonly sessionTouchedPaths?: readonly string[];
      readonly protectedPeerPaths?: readonly string[];
      readonly allowPeerOverlap?: boolean;
    },
  ): Promise<WaveCheckpointRollbackResult>;
}

export interface OrchestratorCommentRequest {
  readonly provider: string;
  readonly issueId: string;
  readonly content: string;
  readonly cwd?: string;
  readonly workspaceId?: string;
  readonly attachments?: readonly string[];
}

export interface OrchestratorCommentResult {
  readonly ok: boolean;
  readonly provider: string;
  readonly issueId: string;
  readonly summary: string;
  readonly error?: string;
}

export interface OrchestratorBridgePort {
  readonly provider: string;
  canHandle(input: { readonly provider?: string; readonly cwd?: string; readonly issueId?: string }): boolean;
  postFollowUpComment(request: OrchestratorCommentRequest): Promise<OrchestratorCommentResult>;
}

/**
 * Outbound Port: Layer 3 LLM synthesizer for per-project deep retrospective reports.
 */
export interface ProjectRetrospectiveSynthesizerPort {
  readonly modelId: string;
  synthesize(dossier: ProjectCausalDossier): Promise<ProjectRetrospectiveReport>;
}

export type RetrospectiveItemDecisionAction = 'adopt' | 'dismiss';

export interface RetrospectiveDecisionResult {
  readonly ok: boolean;
  readonly projectKey: string;
  readonly itemId: string;
  readonly action: RetrospectiveItemDecisionAction;
  readonly message: string;
  readonly adoptedAssetId?: string;
  readonly targetPath?: string;
  readonly snapshot: ProjectRetrospectiveSnapshot;
}

/**
 * Outbound Port: Persistent traceable decision & shadow immune ledger (`~/.smartflow/trace.db`).
 */
export interface ImmuneTraceStorePort {
  record(entry: ImmuneTraceRecord): void;
  getById(traceId: string): ImmuneTraceRecord | undefined;
  listRecent(options?: ImmuneTraceQueryOptions): readonly ImmuneTraceRecord[];
  listPendingCounterfactuals(options?: {
    readonly olderThanMs?: number;
    readonly sessionId?: string;
    readonly limit?: number;
  }): readonly ImmuneTraceRecord[];
  updateCounterfactual(traceId: string, result: ImmuneCounterfactualResult): boolean;
  updateUserFeedback(
    traceId: string,
    feedback: ImmuneUserFeedback,
    note?: string,
    feedbackAt?: number,
  ): boolean;
  summarizeByRule(options?: { readonly sinceMs?: number }): readonly ImmuneRuleAuditStats[];
}

/**
 * Outbound Port: Local context & skill ablation scanner and reversible archive manager.
 */
export interface ContextAblationPort {
  scan(options?: {
    readonly windowDays?: number;
    readonly projectDirs?: readonly string[];
  }): Promise<ContextAblationSnapshot>;
  archiveAsset(assetId: string): Promise<ContextAblationActionResult>;
  restoreAsset(assetId: string): Promise<ContextAblationActionResult>;
}

/**
 * Outbound Port: Host-wide Coding Agent hook inventory & safe reversible governance
 * (mute / restore / backup-and-uninstall across Antigravity, Claude Code, Codex, WorkBuddy, DSH, Copilot, Pi).
 */
export interface LocalHookRegistryPort {
  inspectSnapshot(options?: { readonly nowMs?: number }): Promise<LocalHooksSnapshot>;
  mutateHook(input: {
    readonly hookId: string;
    readonly action: LocalHookMutationAction;
    readonly nowMs?: number;
  }): Promise<LocalHookMutationResult>;
}

export * from './live.js';
export * from './managed-artifacts.js';
export * from './context-policy.js';
export * from './cache-keepalive.js';
