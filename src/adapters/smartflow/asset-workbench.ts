import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import { loadSmartFlowConfig } from '@smartflow/adapters';
import type { ReplayInvocationSample } from '../../domain/artifact-effectiveness.js';
import {
  auditLegacyActiveAssets,
  buildUpgradeMigrationNotice,
  clearRuleDocClauseCache,
  isWorkflowCoveredByActiveSkills,
  type DistilledObservabilitySnapshot,
} from '../../domain/distillation/index.js';
import type {
  AssetAiReview,
  AssetCandidate,
  AssetDecisionRequest,
  AssetDecisionResult,
  AssetDismissReason,
  AssetWorkbenchSnapshot,
  DistillPolicyConfig,
  LegacyAssetAuditCode,
  LiveDistillPrompt,
  SemanticVerdictInput,
  SignalAtom,
  UpgradeMigrationNotice,
} from '../../domain/types.js';
import type { AssetReviewContext, AssetWorkbenchPort } from '../../ports/index.js';
import { listExecutableSkillsSync } from '../managed-artifacts/fs-executable-skill-store.js';
import { FsHandbookStore } from '../managed-artifacts/fs-handbook-store.js';
import type { VigilPathOptions } from '../managed-artifacts/paths.js';
import { DistillPolicyStore } from './distill-policy-store.js';
export { ensureTraceDbPerformanceIndexes } from './workbench/workbench-types.js';
import {
  applyPromote,
  applyTerminalDismiss,
  archiveAssetsForUninstalledArtifacts as archiveUninstalledAssets,
  demoteActiveAssetToProject as demoteAssetToProject,
  disableActiveAsset as disableActiveAssetOnDisk,
  evolveSkillAsset as evolveSkillAssetOnDisk,
  handleLegacyAuditAction as executeLegacyAuditAction,
  promoteActiveAssetToGlobal as promoteAssetToGlobal,
  recordRetrospectiveDismissalNegativeSample as recordRetrospectiveNegativeSample,
  saveAiReviewForCandidate,
  type AssetDeploymentContext,
} from './workbench/asset-deployment.js';
import {
  attachShadowReplay,
  buildLivePromptsFromCandidates,
  buildVerdictCandidates,
  buildViolatedUpgradeCandidates,
  loadDraftAiReviews,
  loadHandledAssetIds,
  loadHandledFingerprints,
  loadRecentReplayInvocationSamples,
  rankAndCapCandidates,
} from './workbench/candidate-helpers.js';
import {
  buildCorpusRuleDocs,
  buildGlobalCorpus,
  collectExistingRulesExcerpt,
  loadProjectMap,
  loadRecentDismissedHints,
} from './workbench/corpus-and-targets.js';
import {
  reconcileDiskTruth as reconcileWorkbenchDiskTruth,
  syncExternalPolicyRuleDeleted as syncDeletedExternalPolicyRule,
  syncExternalPolicyRuleUpserted as syncUpsertedExternalPolicyRule,
  type DiskReconcilerContext,
} from './workbench/disk-reconciler.js';
import {
  buildDistilledObservabilitySnapshot,
  getActiveObservabilitySnapshot as loadActiveObservabilitySnapshot,
  loadHistoricalCommandSamples,
  loadLegacyActiveAssets,
} from './workbench/observability-aggregator.js';
import {
  buildAutoDeliveryContractCandidates,
  buildLiveCorrectionCandidates,
  buildSignalCandidates,
  type SignalCandidateContext,
} from './workbench/signal-candidates.js';
import {
  computeCandidateSourceDigest,
  countActiveAssets,
  emptyObservabilitySnapshot,
  ensureAssetsReviewColumns,
  extractExecutableSkillFromDraft,
  isLegacyMigratedSignal,
  openReadOnlyDb,
  overlapsL0EfficiencyPlaybook,
  type CorpusPool,
  type DistillRunContext,
  type PolicyDraftEnvelope,
  type SqliteAssetWorkbenchOptions,
} from './workbench/workbench-types.js';

export type { PolicyDraftEnvelope, SqliteAssetWorkbenchOptions };
export {
  ensureAssetsReviewColumns,
  isLegacyMigratedSignal,
  overlapsL0EfficiencyPlaybook,
};
export { compilePolicyDraftForCandidate } from './workbench/policy-compiler.js';

export class SqliteAssetWorkbenchAdapter implements AssetWorkbenchPort {
  private readonly dbPath: string;
  private readonly homeDir: string;
  private readonly configPath?: string;
  private readonly pathOpts: VigilPathOptions;
  private readonly handbookStore: FsHandbookStore;
  private readonly policyStore: DistillPolicyStore;
  private readonly hasLlmConfiguredResolver?: boolean | (() => boolean);
  private lastPendingSemanticBatch: SignalAtom[] = [];
  private lastLivePrompts: LiveDistillPrompt[] = [];
  private readonly candidateAtomFingerprints = new Map<string, string>();
  private readonly mergedCandidateFingerprints = new Map<string, readonly string[]>();
  private lastSnapshotCandidates: readonly AssetCandidate[] = [];
  private lastWorkbenchSnapshot: AssetWorkbenchSnapshot | undefined;
  private readonly recentlyPromotedCandidates = new Map<string, AssetCandidate>();

  constructor(options?: SqliteAssetWorkbenchOptions) {
    this.homeDir = options?.homeDir ?? homedir();
    this.dbPath = options?.dbPath ?? join(this.homeDir, '.smartflow', 'trace.db');
    this.configPath =
      options?.homeDir !== undefined
        ? join(this.homeDir, '.smartflow', 'config.json')
        : undefined;
    this.pathOpts = {
      homeDir: this.homeDir,
      ...(options?.vigilRoot === undefined ? {} : { vigilRoot: options.vigilRoot }),
    };
    this.handbookStore = new FsHandbookStore(this.pathOpts);
    this.hasLlmConfiguredResolver = options?.hasLlmConfigured;
    this.policyStore =
      options?.policyStore ??
      new DistillPolicyStore({
        ...(options?.distillPolicyPath === undefined
          ? {}
          : { filePath: options.distillPolicyPath }),
        homeDir: this.homeDir,
        traceDbPath: this.dbPath,
      });
  }

  private get reconcilerCtx(): DiskReconcilerContext {
    return {
      dbPath: this.dbPath,
      homeDir: this.homeDir,
      ...(this.configPath === undefined ? {} : { configPath: this.configPath }),
      pathOpts: this.pathOpts,
      handbookStore: this.handbookStore,
    };
  }

  private get deploymentCtx(): AssetDeploymentContext {
    return {
      ...this.reconcilerCtx,
      policyStore: this.policyStore,
      candidateAtomFingerprints: this.candidateAtomFingerprints,
      mergedCandidateFingerprints: this.mergedCandidateFingerprints,
    };
  }

  private get signalCtx(): SignalCandidateContext {
    return {
      homeDir: this.homeDir,
      pathOpts: this.pathOpts,
      policyStore: this.policyStore,
      candidateAtomFingerprints: this.candidateAtomFingerprints,
      mergedCandidateFingerprints: this.mergedCandidateFingerprints,
    };
  }

  private resolveHasLlmConfigured(override?: boolean): boolean {
    if (override !== undefined) return override;
    if (typeof this.hasLlmConfiguredResolver === 'function') {
      return this.hasLlmConfiguredResolver();
    }
    return this.hasLlmConfiguredResolver ?? false;
  }

  listCandidates(): readonly AssetCandidate[] {
    return this.getWorkbenchSnapshot().candidates;
  }

  updateDistillPolicy(patch: Partial<DistillPolicyConfig>): DistillPolicyConfig {
    return this.policyStore.updatePolicy(patch);
  }

  rescueRejectedCandidate(fingerprint: string): boolean {
    return this.policyStore.rescueFingerprint(fingerprint);
  }

  dismissMigrationNotice(): void {
    this.policyStore.dismissMigrationNotice();
  }

  markCandidatesSeen(candidateIds?: readonly string[]): void {
    const ids =
      candidateIds !== undefined && candidateIds.length > 0
        ? candidateIds
        : this.getWorkbenchSnapshot().candidates.map((c) => c.id);
    this.policyStore.markCandidatesSeen(ids);
  }

  handleLegacyAuditAction(input: {
    readonly assetId: string;
    readonly code: LegacyAssetAuditCode;
    readonly action: 'keep' | 'narrow';
    readonly narrowPattern?: string;
  }): { readonly ok: boolean; readonly message: string } {
    return executeLegacyAuditAction(this.deploymentCtx, input);
  }

  disableActiveAsset(assetId: string): { readonly ok: boolean; readonly message: string } {
    return disableActiveAssetOnDisk(this.deploymentCtx, assetId);
  }

  promoteActiveAssetToGlobal(assetId: string): { readonly ok: boolean; readonly message: string } {
    return promoteAssetToGlobal(this.deploymentCtx, assetId);
  }

  demoteActiveAssetToProject(assetId: string): { readonly ok: boolean; readonly message: string } {
    return demoteAssetToProject(this.deploymentCtx, assetId);
  }

  evolveSkillAsset(
    assetId: string,
    action: 'escalate_l3_gate' | 'revoke_l3_gate',
  ): { readonly ok: boolean; readonly message: string } {
    return evolveSkillAssetOnDisk(this.deploymentCtx, assetId, action);
  }

  getPendingSemanticBatch(): readonly SignalAtom[] {
    return this.lastPendingSemanticBatch;
  }

  applySemanticVerdict(fingerprint: string, verdict: SemanticVerdictInput): void {
    this.policyStore.setCachedSemanticVerdict(fingerprint, verdict);
  }

  needsV2MigrationScan(): boolean {
    return this.policyStore.needsV2MigrationScan();
  }

  markV2MigrationCompleted(stats: {
    readonly filteredCount: number;
    readonly preservedActiveCount: number;
  }): void {
    this.policyStore.markV2MigrationCompleted(stats);
  }

  runV2MigrationScanIfNeeded(): AssetWorkbenchSnapshot | undefined {
    if (!this.policyStore.needsV2MigrationScan()) {
      return undefined;
    }
    const snapshot = this.getWorkbenchSnapshot();
    const db = openReadOnlyDb(this.dbPath);
    let preservedActiveCount = 0;
    if (db !== undefined) {
      try {
        preservedActiveCount = countActiveAssets(db);
      } finally {
        try {
          db.close();
        } catch {
          // Ignore close errors
        }
      }
    }
    const filteredCount = snapshot.rejectedCandidates.filter(
      (item) => item.migratedFromLegacy !== false,
    ).length;
    this.policyStore.markV2MigrationCompleted({
      filteredCount,
      preservedActiveCount,
    });
    return this.getWorkbenchSnapshot();
  }

  handleLiveDistillAction(input: {
    readonly promptId: string;
    readonly action: 'promote' | 'dismiss';
    readonly dismissReason?: AssetDismissReason;
  }): AssetDecisionResult {
    const snapshot = this.getWorkbenchSnapshot();
    const prompt = snapshot.livePrompts.find((p) => p.promptId === input.promptId);
    if (prompt === undefined) {
      return {
        candidateId: input.promptId,
        action: input.action,
        ok: false,
        message: '该实时提示已过期或已处理',
      };
    }

    if (input.action === 'promote') {
      const result = this.applyDecision({
        candidateId: prompt.atomId,
        action: 'promote',
      });
      if (result.ok) {
        this.policyStore.dismissLivePrompt(input.promptId);
      }
      return result;
    }

    this.policyStore.dismissLivePrompt(input.promptId);
    if (input.dismissReason !== undefined) {
      const dismissResult = this.applyDecision({
        candidateId: prompt.atomId,
        action: 'dismiss',
        dismissReason: input.dismissReason,
      });
      if (dismissResult.ok) {
        return dismissResult;
      }
    }
    return {
      candidateId: prompt.atomId,
      action: 'dismiss',
      ok: true,
      message: '已忽略该实时提示，后续不再打扰',
    };
  }

  getWorkbenchSnapshot(options?: {
    readonly hasLlmConfigured?: boolean;
    readonly nowMs?: number;
  }): AssetWorkbenchSnapshot {
    const nowMs = options?.nowMs ?? Date.now();
    const hasLlmConfigured = this.resolveHasLlmConfigured(options?.hasLlmConfigured);
    const policy = this.policyStore.getPolicy();
    const policyState = this.policyStore.getState();
    const idleBudgetStatus = this.policyStore.getIdleBudgetStatus(hasLlmConfigured, nowMs);

    this.reconcileDiskTruth();

    const db = openReadOnlyDb(this.dbPath);
    if (db === undefined) {
      this.lastPendingSemanticBatch = [];
      this.lastLivePrompts = [];
      this.candidateAtomFingerprints.clear();
      return {
        candidates: [],
        rejectedCandidates: [],
        totalRejectedCount: 0,
        distillPolicy: policy,
        legacyAuditFindings: [],
        idleBudgetStatus: this.policyStore.getIdleBudgetStatus(hasLlmConfigured, nowMs, {
          pendingSemanticCount: 0,
        }),
        livePrompts: [],
        unreadCandidateCount: 0,
        unreadCandidateIds: [],
        observability: emptyObservabilitySnapshot(nowMs),
      };
    }

    try {
      this.candidateAtomFingerprints.clear();
      const config = loadSmartFlowConfig(this.configPath);
      const projectMap = loadProjectMap(db, config, this.homeDir);
      const handledFingerprints = loadHandledFingerprints(db);
      const draftReviews = loadDraftAiReviews(db);
      const fileCache = new Map<string, string | null>();
      const globalCorpus = buildGlobalCorpus(this.homeDir, this.pathOpts, fileCache);
      const projectCorpusCache = new Map<string, CorpusPool>();
      let cachedReplaySamples: readonly ReplayInvocationSample[] | null | undefined;
      const getReplaySamples = (): readonly ReplayInvocationSample[] | null => {
        if (cachedReplaySamples === undefined) {
          cachedReplaySamples = loadRecentReplayInvocationSamples(db, nowMs) ?? null;
        }
        return cachedReplaySamples;
      };
      const activeAssets = loadLegacyActiveAssets(db, fileCache, this.reconcilerCtx);
      const historyCommands =
        activeAssets.length > 0
          ? loadHistoricalCommandSamples(db, nowMs, getReplaySamples() ?? [])
          : [];
      const legacyAuditFindings = auditLegacyActiveAssets(
        activeAssets,
        historyCommands,
        nowMs,
      ).filter((f) => !this.policyStore.isLegacyAuditDismissed(f.assetId, f.code));

      const remainingSemanticBudget = Math.max(
        0,
        policy.idleSemanticBudgetPerDay - idleBudgetStatus.usedToday,
      );

      const v2Ctx: DistillRunContext = {
        policy,
        policyState,
        hasLlmConfigured,
        nowMs,
        remainingSemanticBudget,
        idleBudgetUsedToday: idleBudgetStatus.usedToday,
        rescuedFingerprints: this.policyStore.getRescuedFingerprints(),
        dismissedMemories: this.policyStore.getDismissedMemories(),
        rejected: [],
        pendingSemanticBatch: [],
        existingRuleDocs: buildCorpusRuleDocs(globalCorpus),
        filteredLegacyCount: 0,
      };

      const candidates: AssetCandidate[] = [];

      const {
        candidates: violatedUpgradeCandidates,
        coveredFingerprints: violatedSourceFingerprints,
      } = buildViolatedUpgradeCandidates(
        this.reconcilerCtx,
        db,
        projectMap,
        handledFingerprints,
        fileCache,
        v2Ctx,
      );
      candidates.push(...violatedUpgradeCandidates);

      const effectiveHandled = new Set<string>([
        ...handledFingerprints,
        ...violatedSourceFingerprints,
      ]);

      const verdictCandidates = buildVerdictCandidates(
        this.reconcilerCtx,
        db,
        config,
        projectMap,
        effectiveHandled,
        fileCache,
        globalCorpus,
        projectCorpusCache,
        v2Ctx,
      );
      candidates.push(...verdictCandidates);
      candidates.push(
        ...buildSignalCandidates(
          this.signalCtx,
          db,
          config,
          projectMap,
          effectiveHandled,
          fileCache,
          projectCorpusCache,
          v2Ctx,
        ),
      );
      if (policy.autoDeliveryContractsEnabled) {
        candidates.push(
          ...buildAutoDeliveryContractCandidates(
            this.reconcilerCtx,
            db,
            projectMap,
            effectiveHandled,
            verdictCandidates,
            fileCache,
            v2Ctx.nowMs,
          ),
        );
      }

      try {
        const handledAssetIds = loadHandledAssetIds(db);
        const existingIds = new Set(candidates.map((item) => item.id));
        const existingFingerprints = new Set(candidates.map((item) => item.fingerprint));
        const correctionCandidates = buildLiveCorrectionCandidates(
          this.signalCtx,
          db,
          projectMap,
          effectiveHandled,
          handledAssetIds,
          v2Ctx,
        );
        for (const candidate of correctionCandidates) {
          if (
            existingIds.has(candidate.id) ||
            existingFingerprints.has(candidate.fingerprint)
          ) {
            continue;
          }
          existingIds.add(candidate.id);
          existingFingerprints.add(candidate.fingerprint);
          candidates.push(candidate);
        }
      } catch {
        // Fail-open: never break existing candidates if live_correction_events is absent or malformed
      }

      const filteredCandidates = candidates.filter(
        (candidate) =>
          !(
            candidate.scope === 'global' &&
            candidate.exportKind === 'l1_rule' &&
            overlapsL0EfficiencyPlaybook(`${candidate.title}\n${candidate.draftContent}`)
          ),
      );

      const rankedCandidates = rankAndCapCandidates(filteredCandidates);
      const replayedCandidates =
        rankedCandidates.length > 0
          ? attachShadowReplay(db, rankedCandidates, getReplaySamples(), nowMs)
          : [];
      const finalCandidates = replayedCandidates.map((candidate) => {
        const refreshedDigest = computeCandidateSourceDigest(
          candidate.title,
          candidate.draftContent,
          candidate.evidences,
          {
            exportKind: candidate.exportKind,
            scope: candidate.scope,
            ...(candidate.shadowReplay === undefined ? {} : { shadowReplay: candidate.shadowReplay }),
          },
        );
        const updatedCandidate: AssetCandidate = {
          ...candidate,
          sourceDigest: refreshedDigest,
        };
        const matched =
          draftReviews.byFingerprint.get(updatedCandidate.fingerprint) ??
          draftReviews.byAssetId.get(updatedCandidate.id);
        if (
          matched === undefined ||
          (matched.sourceDigest !== undefined &&
            updatedCandidate.sourceDigest !== undefined &&
            matched.sourceDigest !== updatedCandidate.sourceDigest)
        ) {
          return updatedCandidate;
        }
        return {
          ...updatedCandidate,
          aiReview: matched.review,
        };
      });

      this.lastPendingSemanticBatch = [...v2Ctx.pendingSemanticBatch].sort(
        (a, b) =>
          Number(b.triggeredInLiveFlow) - Number(a.triggeredInLiveFlow) ||
          b.latestAt - a.latestAt,
      );

      const livePrompts = buildLivePromptsFromCandidates(
        this.policyStore,
        finalCandidates,
        policy,
        nowMs,
      );
      this.lastLivePrompts = [...livePrompts];

      const sortedRejected = [...v2Ctx.rejected].sort((a, b) => {
        const aMig = a.migratedFromLegacy ? 1 : 0;
        const bMig = b.migratedFromLegacy ? 1 : 0;
        if (aMig !== bMig) return bMig - aMig;
        return b.latestAt - a.latestAt;
      });
      const cappedRejected = sortedRejected.slice(0, 40);

      let migrationNotice: UpgradeMigrationNotice | undefined;
      if (!policyState.migrationNoticeDismissed) {
        const legacyTaggedCount = v2Ctx.rejected.filter((r) => r.migratedFromLegacy === true).length;
        const measuredLegacyFiltered =
          v2Ctx.filteredLegacyCount > 0 ? v2Ctx.filteredLegacyCount : legacyTaggedCount;
        const effectiveFilteredCount =
          policyState.migrationCompletedAt !== undefined
            ? policyState.migrationFilteredCount
            : measuredLegacyFiltered;
        migrationNotice = buildUpgradeMigrationNotice({
          previousEngineVersion: policyState.previousEngineVersion,
          currentEngineVersion: policy.engineVersion,
          preservedActiveAssetCount: activeAssets.length,
          filteredLegacyCandidateCount: effectiveFilteredCount,
        });
      }

      const unreadCandidateIds = this.policyStore.listUnseenCandidateIds(
        finalCandidates.map((c) => c.id),
      );
      const unreadCandidateCount = unreadCandidateIds.length;
      const finalIdleBudgetStatus = this.policyStore.getIdleBudgetStatus(
        hasLlmConfigured,
        nowMs,
        { pendingSemanticCount: this.lastPendingSemanticBatch.length },
      );

      const observability = buildDistilledObservabilitySnapshot(
        this.reconcilerCtx,
        db,
        fileCache,
        nowMs,
      );
      this.lastSnapshotCandidates = finalCandidates;

      const snapshot: AssetWorkbenchSnapshot = {
        candidates: finalCandidates,
        rejectedCandidates: cappedRejected,
        totalRejectedCount: sortedRejected.length,
        distillPolicy: policy,
        ...(migrationNotice === undefined ? {} : { migrationNotice }),
        legacyAuditFindings,
        idleBudgetStatus: finalIdleBudgetStatus,
        livePrompts,
        unreadCandidateCount,
        unreadCandidateIds,
        observability,
      };
      this.lastWorkbenchSnapshot = snapshot;
      return snapshot;
    } catch {
      this.lastPendingSemanticBatch = [];
      this.lastLivePrompts = [];
      return {
        candidates: [],
        rejectedCandidates: [],
        totalRejectedCount: 0,
        distillPolicy: policy,
        legacyAuditFindings: [],
        idleBudgetStatus: this.policyStore.getIdleBudgetStatus(hasLlmConfigured, nowMs, {
          pendingSemanticCount: 0,
        }),
        livePrompts: [],
        unreadCandidateCount: 0,
        unreadCandidateIds: [],
        observability: emptyObservabilitySnapshot(nowMs),
      };
    } finally {
      clearRuleDocClauseCache();
      try {
        db.close();
      } catch {
        // Ignore close errors
      }
    }
  }

  buildReviewContext(candidateId: string): AssetReviewContext | undefined {
    const candidate = this.listCandidates().find((item) => item.id === candidateId);
    if (candidate === undefined) {
      return undefined;
    }

    const sourceDigest =
      candidate.sourceDigest ??
      computeCandidateSourceDigest(candidate.title, candidate.draftContent, candidate.evidences, {
        exportKind: candidate.exportKind,
        scope: candidate.scope,
        ...(candidate.shadowReplay === undefined ? {} : { shadowReplay: candidate.shadowReplay }),
      });
    const fileCache = new Map<string, string | null>();
    const existingRulesExcerpt = collectExistingRulesExcerpt(
      this.reconcilerCtx,
      candidate,
      fileCache,
    );
    const recentDismissedHints = loadRecentDismissedHints(this.dbPath);

    return {
      candidate: {
        ...candidate,
        sourceDigest,
      },
      sourceDigest,
      existingRulesExcerpt,
      ...(recentDismissedHints.length > 0 ? { recentDismissedHints } : {}),
    };
  }

  saveAiReview(candidateId: string, review: AssetAiReview): void {
    const candidate = this.listCandidates().find((item) => item.id === candidateId);
    if (candidate === undefined) {
      return;
    }
    saveAiReviewForCandidate(this.dbPath, candidate, review);
  }

  archiveAssetsForUninstalledArtifacts(input: {
    readonly targetPaths?: readonly string[];
    readonly assetIds?: readonly string[];
    readonly purgeAllActive?: boolean;
  }): number {
    return archiveUninstalledAssets(this.deploymentCtx, input);
  }

  refreshSnapshotAfterMutation(options?: {
    readonly hasLlmConfigured?: boolean;
    readonly nowMs?: number;
    readonly removedCandidateId?: string;
    readonly restoredAssetId?: string;
    readonly pruneCoveredSkills?: boolean;
    readonly refreshObservability?: boolean;
  }): AssetWorkbenchSnapshot {
    const nowMs = options?.nowMs ?? Date.now();
    const hasLlmConfigured =
      options?.hasLlmConfigured ??
      (typeof this.hasLlmConfiguredResolver === 'function'
        ? this.hasLlmConfiguredResolver()
        : (this.hasLlmConfiguredResolver ?? false));

    const prev = this.lastWorkbenchSnapshot;
    if (prev === undefined) {
      return this.getWorkbenchSnapshot({ hasLlmConfigured, nowMs });
    }

    let nextCandidates = prev.candidates;
    if (options?.removedCandidateId !== undefined) {
      nextCandidates = nextCandidates.filter((c) => c.id !== options.removedCandidateId);
    }

    if (options?.pruneCoveredSkills === true && nextCandidates.some((c) => c.exportKind === 'l2_skill')) {
      const activeSkillsByProject = new Map<string, Array<readonly string[]>>();
      for (const skill of listExecutableSkillsSync(this.pathOpts)) {
        if (skill.steps.length === 0) continue;
        const keys = new Set<string>();
        if (skill.projectCwd !== undefined && skill.projectCwd.trim().length > 0) {
          keys.add(skill.projectCwd.trim());
        }
        if (skill.projectName !== undefined && skill.projectName.trim().length > 0) {
          keys.add(skill.projectName.trim());
        }
        for (const key of keys) {
          const list = activeSkillsByProject.get(key) ?? [];
          list.push(skill.steps);
          activeSkillsByProject.set(key, list);
        }
      }
      if (activeSkillsByProject.size > 0) {
        nextCandidates = nextCandidates.filter((c) => {
          if (c.exportKind !== 'l2_skill') return true;
          const activeSets = [
            ...(c.projectCwd !== undefined ? (activeSkillsByProject.get(c.projectCwd) ?? []) : []),
            ...(activeSkillsByProject.get(c.projectName) ?? []),
          ];
          if (activeSets.length === 0) return true;
          const extracted = extractExecutableSkillFromDraft(
            c.draftContent,
            c.draftContent,
            c.targetPath,
          );
          if (extracted.steps.length === 0) return true;
          return !isWorkflowCoveredByActiveSkills(extracted.steps, activeSets);
        });
      }
    }

    if (options?.restoredAssetId !== undefined) {
      const restored = this.recentlyPromotedCandidates.get(options.restoredAssetId);
      if (restored !== undefined) {
        this.recentlyPromotedCandidates.delete(options.restoredAssetId);
        if (!nextCandidates.some((c) => c.id === restored.id)) {
          nextCandidates = [restored, ...nextCandidates];
        }
      }
    }

    const nextLivePrompts = buildLivePromptsFromCandidates(
      this.policyStore,
      nextCandidates,
      prev.distillPolicy,
      nowMs,
    );
    this.lastLivePrompts = [...nextLivePrompts];

    let nextObservability = prev.observability;
    if (options?.refreshObservability !== false) {
      this.reconcileDiskTruth();
      if (existsSync(this.dbPath)) {
        let db: DatabaseSync | undefined;
        try {
          db = openReadOnlyDb(this.dbPath);
          if (db !== undefined) {
            nextObservability = buildDistilledObservabilitySnapshot(
              this.reconcilerCtx,
              db,
              new Map(),
              nowMs,
            );
          }
        } catch {
          // Keep previous observability on transient read error
        } finally {
          try {
            db?.close();
          } catch {
            // ignore
          }
        }
      } else {
        nextObservability = emptyObservabilitySnapshot(nowMs);
      }
    }

    const unreadCandidateIds = this.policyStore.listUnseenCandidateIds(
      nextCandidates.map((c) => c.id),
    );
    const unreadCandidateCount = unreadCandidateIds.length;
    const idleBudgetStatus = this.policyStore.getIdleBudgetStatus(hasLlmConfigured, nowMs, {
      pendingSemanticCount: this.lastPendingSemanticBatch.length,
    });

    let nextRejectedCandidates = prev.rejectedCandidates;
    let nextTotalRejectedCount = prev.totalRejectedCount ?? prev.rejectedCandidates.length;
    if (
      options?.removedCandidateId !== undefined ||
      options?.restoredAssetId !== undefined ||
      options?.refreshObservability !== false
    ) {
      const savedPending = this.lastPendingSemanticBatch;
      const savedPrompts = this.lastLivePrompts;
      const savedCandidates = this.lastSnapshotCandidates;
      const savedSnapshot = this.lastWorkbenchSnapshot;
      const savedAtomFps = new Map(this.candidateAtomFingerprints);
      const savedMergedFps = new Map(this.mergedCandidateFingerprints);
      try {
        const freshRejected = this.getWorkbenchSnapshot({ hasLlmConfigured, nowMs });
        nextRejectedCandidates = freshRejected.rejectedCandidates;
        nextTotalRejectedCount =
          freshRejected.totalRejectedCount ?? freshRejected.rejectedCandidates.length;
      } catch {
        // Keep previous rejected list on transient read error
      } finally {
        this.lastPendingSemanticBatch = savedPending;
        this.lastLivePrompts = savedPrompts;
        this.lastSnapshotCandidates = savedCandidates;
        this.lastWorkbenchSnapshot = savedSnapshot;
        this.candidateAtomFingerprints.clear();
        for (const [k, v] of savedAtomFps) {
          this.candidateAtomFingerprints.set(k, v);
        }
        this.mergedCandidateFingerprints.clear();
        for (const [k, v] of savedMergedFps) {
          this.mergedCandidateFingerprints.set(k, v);
        }
      }
    }

    const nextSnapshot: AssetWorkbenchSnapshot = {
      ...prev,
      candidates: nextCandidates,
      rejectedCandidates: nextRejectedCandidates,
      totalRejectedCount: nextTotalRejectedCount,
      idleBudgetStatus,
      livePrompts: nextLivePrompts,
      unreadCandidateCount,
      unreadCandidateIds,
      observability: nextObservability,
    };
    this.lastSnapshotCandidates = nextCandidates;
    this.lastWorkbenchSnapshot = nextSnapshot;
    return nextSnapshot;
  }

  applyDecision(decision: AssetDecisionRequest): AssetDecisionResult {
    const candidate =
      this.lastSnapshotCandidates.find((item) => item.id === decision.candidateId) ??
      this.listCandidates().find((item) => item.id === decision.candidateId);
    if (candidate === undefined) {
      return {
        candidateId: decision.candidateId,
        action: decision.action,
        ok: false,
        message: '该候选已处理或不存在',
      };
    }

    let result: AssetDecisionResult;
    if (decision.action === 'archive_covered') {
      result = applyTerminalDismiss(
        this.deploymentCtx,
        candidate,
        'archive_covered',
        'archived',
        decision.dismissReason ?? 'covered',
        '已确认覆盖并归档 ✓',
      );
    } else if (decision.action === 'dismiss') {
      result = applyTerminalDismiss(
        this.deploymentCtx,
        candidate,
        'dismiss',
        'dismissed',
        decision.dismissReason,
        '已忽略该条经验，后续不再提示',
      );
    } else {
      result = applyPromote(
        this.deploymentCtx,
        candidate,
        decision.targetOptionId,
        decision.overrideDraft,
      );
    }
    if (result.ok) {
      if (decision.action === 'promote') {
        this.recentlyPromotedCandidates.delete(candidate.id);
        this.recentlyPromotedCandidates.set(candidate.id, candidate);
        if (this.recentlyPromotedCandidates.size > 64) {
          const oldestKey = this.recentlyPromotedCandidates.keys().next().value;
          if (oldestKey !== undefined) {
            this.recentlyPromotedCandidates.delete(oldestKey);
          }
        }
      }
      this.lastSnapshotCandidates = this.lastSnapshotCandidates.filter(
        (item) => item.id !== decision.candidateId,
      );
    }
    return result;
  }

  reconcileDiskTruth(): { readonly archivedAssetIds: readonly string[] } {
    const res = reconcileWorkbenchDiskTruth(this.reconcilerCtx);
    if (res.archivedAssetIds.length > 0) {
      this.lastWorkbenchSnapshot = undefined;
    }
    return res;
  }

  getActiveObservabilitySnapshot(nowMs = Date.now()): DistilledObservabilitySnapshot {
    return loadActiveObservabilitySnapshot(this.reconcilerCtx, nowMs, () => {
      this.lastWorkbenchSnapshot = undefined;
    });
  }

  syncExternalPolicyRuleDeleted(ruleId: string): {
    readonly affectedAssetIds: readonly string[];
    readonly snapshotChanged: boolean;
  } {
    const res = syncDeletedExternalPolicyRule(this.reconcilerCtx, ruleId);
    if (res.snapshotChanged) {
      this.lastWorkbenchSnapshot = undefined;
    }
    return res;
  }

  syncExternalPolicyRuleUpserted(
    ruleId: string,
    patch?: {
      readonly pattern?: string;
      readonly action?: string;
      readonly enabled?: boolean;
    },
  ): {
    readonly affectedAssetIds: readonly string[];
    readonly snapshotChanged: boolean;
  } {
    const res = syncUpsertedExternalPolicyRule(this.reconcilerCtx, ruleId, patch);
    if (res.snapshotChanged) {
      this.lastWorkbenchSnapshot = undefined;
    }
    return res;
  }

  recordRetrospectiveDismissalNegativeSample(params: {
    readonly projectKey: string;
    readonly title: string;
    readonly category: string;
    readonly pattern?: string;
  }): void {
    recordRetrospectiveNegativeSample(this.policyStore, params);
  }
}
