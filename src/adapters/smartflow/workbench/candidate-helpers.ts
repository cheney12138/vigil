import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import type { SmartFlowConfig } from '@smartflow/adapters';
import {
  clusterInteractionVerdicts,
  type InteractionVerdict,
} from '@smartflow/core';
import {
  DEFAULT_SHADOW_REPLAY_WINDOW_DAYS,
  buildShadowReplaySummary,
  extractCandidateReplayMatcher,
  matchesInvocationForReplay,
  type ReplayInvocationSample,
} from '../../../domain/artifact-effectiveness.js';
import {
  isForbiddenBroadRegex,
  verifyWithHonestShadowReplay,
} from '../../../domain/distillation/index.js';
import type {
  AssetCandidate,
  AssetEvidenceSnippet,
  AssetTargetOption,
  AtomDetectorId,
  CompiledAtomDraft,
  DismissedNegativeMemory,
  DistillPolicyConfig,
  DistilledCandidate,
  GateDecisionStep,
  HistoricalCommandSample,
  HonestShadowReplay,
  LiveDistillPrompt,
  RejectedAtomRecord,
} from '../../../domain/types.js';
import {
  formatDisplayPath,
  vigilProjectPolicyPath,
} from '../../managed-artifacts/paths.js';
import type { DistillPolicyStore } from '../distill-policy-store.js';
import {
  buildGlobalTargetOptions,
  buildProjectTargetOptions,
  findMatchingRulebook,
  getProjectCorpus,
  isAlreadyExported,
  isCoveredByCorpus,
  resolveProject,
  resolveProjectCwdFromAssetRow,
} from './corpus-and-targets.js';
import {
  buildPolicyPreviewDiff,
  compilePolicyDraftForCandidate,
} from './policy-compiler.js';
import {
  asFiniteNumber,
  asNonEmptyString,
  asRecord,
  candidateScore,
  CATEGORY_LABELS,
  cleanRuleTitle,
  clipText,
  collapseWs,
  computeCandidateSourceDigest,
  DETECTOR_LABELS,
  getTableColumns,
  HANDLED_ASSET_STATUSES,
  isLegacyMigratedSignal,
  isOneOffTaskCluster,
  isReturnableArchived,
  mapCategoryToTopic,
  MAX_CANDIDATES,
  MS_PER_DAY,
  overlapsL0EfficiencyPlaybook,
  parseCachedAiReview,
  parseJsonStringArray,
  passesRecurrenceOrInvariantGate,
  readTargetFileCached,
  rowToInteractionVerdict,
  sha1Hex,
  tableExists,
  type CorpusPool,
  type DistillRunContext,
  type DraftReviewEntry,
  type RawAssetRow,
  type RawShadowReplayInvocationRow,
  type ResolvedProject,
  type WorkbenchPathContext,
} from './workbench-types.js';

export function loadHandledFingerprints(db: DatabaseSync): Set<string> {
  const handled = new Set<string>();
  if (!tableExists(db, 'assets')) {
    return handled;
  }

  const cols = getTableColumns(db, 'assets');
  const selectDismissReason = cols.has('dismiss_reason') ? ', dismiss_reason' : '';
  const rows = db
    .prepare(`SELECT fingerprint, status${selectDismissReason} FROM assets`)
    .all() as readonly RawAssetRow[];

  for (const row of rows) {
    const fingerprint = asNonEmptyString(row.fingerprint);
    const status = asNonEmptyString(row.status);
    const dismissReason = asNonEmptyString(row.dismiss_reason);
    if (isReturnableArchived(status, dismissReason)) {
      continue;
    }
    if (
      fingerprint !== undefined &&
      status !== undefined &&
      HANDLED_ASSET_STATUSES.has(status)
    ) {
      handled.add(fingerprint);
    }
  }
  return handled;
}

export function loadHandledAssetIds(db: DatabaseSync): Set<string> {
  const handled = new Set<string>();
  if (!tableExists(db, 'assets')) {
    return handled;
  }

  const cols = getTableColumns(db, 'assets');
  const selectDismissReason = cols.has('dismiss_reason') ? ', dismiss_reason' : '';
  const rows = db
    .prepare(`SELECT asset_id, status${selectDismissReason} FROM assets`)
    .all() as readonly RawAssetRow[];

  for (const row of rows) {
    const assetId = asNonEmptyString(row.asset_id);
    const status = asNonEmptyString(row.status);
    const dismissReason = asNonEmptyString(row.dismiss_reason);
    if (isReturnableArchived(status, dismissReason)) {
      continue;
    }
    if (
      assetId !== undefined &&
      status !== undefined &&
      HANDLED_ASSET_STATUSES.has(status)
    ) {
      handled.add(assetId);
    }
  }
  return handled;
}

export function loadDraftAiReviews(db: DatabaseSync): {
  readonly byFingerprint: ReadonlyMap<string, DraftReviewEntry>;
  readonly byAssetId: ReadonlyMap<string, DraftReviewEntry>;
} {
  const byFingerprint = new Map<string, DraftReviewEntry>();
  const byAssetId = new Map<string, DraftReviewEntry>();
  if (!tableExists(db, 'assets')) {
    return { byFingerprint, byAssetId };
  }

  const cols = getTableColumns(db, 'assets');
  if (!cols.has('ai_review_json')) {
    return { byFingerprint, byAssetId };
  }

  const selectDigest = cols.has('source_digest') ? ', source_digest' : '';
  const selectDismissReason = cols.has('dismiss_reason') ? ', dismiss_reason' : '';
  const rows = db
    .prepare(
      `SELECT asset_id, fingerprint, status, ai_review_json${selectDigest}${selectDismissReason}
       FROM assets
       WHERE ai_review_json IS NOT NULL`,
    )
    .all() as readonly RawAssetRow[];

  for (const row of rows) {
    const status = asNonEmptyString(row.status) ?? 'draft';
    const dismissReason = asNonEmptyString(row.dismiss_reason);
    if (
      HANDLED_ASSET_STATUSES.has(status) &&
      !isReturnableArchived(status, dismissReason)
    ) {
      continue;
    }
    const review = parseCachedAiReview(row.ai_review_json);
    if (review === undefined) {
      continue;
    }
    const sourceDigest = asNonEmptyString(row.source_digest);
    const entry: DraftReviewEntry = {
      review,
      ...(sourceDigest === undefined ? {} : { sourceDigest }),
    };
    const fp = asNonEmptyString(row.fingerprint);
    const assetId = asNonEmptyString(row.asset_id);
    if (fp !== undefined) {
      byFingerprint.set(fp, entry);
    }
    if (assetId !== undefined) {
      byAssetId.set(assetId, entry);
    }
  }

  return { byFingerprint, byAssetId };
}

export function isRescued(
  v2Ctx: DistillRunContext,
  ...fingerprints: Array<string | undefined>
): boolean {
  for (const fp of fingerprints) {
    if (fp === undefined || fp.trim().length === 0) continue;
    if (v2Ctx.rescuedFingerprints.has(fp)) {
      return true;
    }
    const norm = fp.trim().toLowerCase().replace(/\s+/gu, ' ');
    for (const rescued of v2Ctx.rescuedFingerprints) {
      if (rescued.trim().toLowerCase().replace(/\s+/gu, ' ') === norm) {
        return true;
      }
    }
  }
  return false;
}

export function findDismissedMemory(
  v2Ctx: DistillRunContext,
  detectorId: AtomDetectorId | undefined,
  ...fingerprints: Array<string | undefined>
): DismissedNegativeMemory | undefined {
  if (isRescued(v2Ctx, ...fingerprints)) {
    return undefined;
  }
  const normCandidates = fingerprints
    .filter((fp): fp is string => Boolean(fp && fp.trim().length > 0))
    .map((fp) => fp.trim().toLowerCase().replace(/\s+/gu, ' '));
  if (normCandidates.length === 0) return undefined;

  return v2Ctx.dismissedMemories.find((mem) => {
    if (mem.detectorId && detectorId && mem.detectorId !== detectorId) {
      return false;
    }
    const memNorm = mem.fingerprint.trim().toLowerCase().replace(/\s+/gu, ' ');
    return normCandidates.includes(memNorm);
  });
}

export function pushRejectedRecord(
  v2Ctx: DistillRunContext,
  record: RejectedAtomRecord,
): void {
  v2Ctx.rejected.push(record);
  if (record.migratedFromLegacy) {
    v2Ctx.filteredLegacyCount += 1;
  }
}

export function buildLivePromptsFromCandidates(
  policyStore: DistillPolicyStore,
  candidates: readonly AssetCandidate[],
  policy: DistillPolicyConfig,
  nowMs: number,
): LiveDistillPrompt[] {
  if (!policy.liveStripEnabled) {
    return [];
  }
  const prompts: LiveDistillPrompt[] = [];
  for (const candidate of candidates) {
    if (!candidate.triggeredInLiveFlow || candidate.overBroadWarning || candidate.shadowReplay?.overBroadWarning) {
      continue;
    }
    const promptId = `live:${candidate.id}`;
    if (policyStore.isLivePromptDismissed(promptId)) {
      continue;
    }
    const targetLayer: 'L1' | 'L3' = candidate.exportKind === 'l3_hook' ? 'L3' : 'L1';
    const replay = candidate.shadowReplay;
    const honestShadowReplay: HonestShadowReplay = {
      windowDays: replay?.windowDays ?? DEFAULT_SHADOW_REPLAY_WINDOW_DAYS,
      scannedCommands: replay?.scannedInvocations ?? 0,
      matchedPastIncidents: replay?.matchedFailureCount ?? 0,
      potentialFalsePositives: replay?.potentialFalsePositiveCount ?? 0,
      falsePositiveRate: replay?.falsePositiveRate ?? null,
      sampleHits: replay?.sampleMatches ?? [],
      sampleFalsePositives: replay?.sampleFalsePositives ?? [],
      verified: replay?.verified ?? (replay?.matchedFailureCount ?? 0) > 0,
      ...(replay?.overBroadWarning === undefined ? {} : { overBroadWarning: replay.overBroadWarning }),
      headline: replay?.headline ?? '实时捕获高确定性规则信号',
    };
    const draft: DistilledCandidate = {
      atomId: candidate.id,
      detectorId: candidate.detectorId ?? 'approval_reject_exact',
      fingerprint: candidate.rawSignalFingerprint ?? candidate.fingerprint,
      targetLayer,
      scope: candidate.scope === 'global' ? 'global' : 'project',
      ...(candidate.projectKey === undefined ? {} : { projectKey: candidate.projectKey }),
      projectName: candidate.projectName,
      title: candidate.title,
      draftContent: candidate.draftContent,
      ...(candidate.downgradedFromL3Reason === undefined
        ? {}
        : { downgradedFromL3Reason: candidate.downgradedFromL3Reason }),
      evidence: candidate.evidences.map((ev) => ({
        quote: ev.quote,
        timestamp: ev.timestamp,
        projectName: candidate.projectName,
      })),
      distinctSessions: candidate.distinctSessionCount,
      totalOccurrences: candidate.hitCount,
      latestAt: candidate.latestAt,
      trace: candidate.decisionTrace ?? [],
      shadowReplay: honestShadowReplay,
      canAutoPromote:
        !honestShadowReplay.overBroadWarning &&
        (targetLayer === 'L3' ? honestShadowReplay.verified : candidate.hitCount >= 2),
      triggeredInLiveFlow: true,
    };
    prompts.push({
      promptId,
      atomId: candidate.id,
      detectorId: candidate.detectorId ?? 'approval_reject_exact',
      projectName: candidate.projectName,
      targetLayer,
      headline: `发现高确定性规则信号：${candidate.title}`,
      actionLabel:
        targetLayer === 'L3' ? '生成 L3 精确拦截规则' : '生成 L1 规范草案',
      draft,
      createdAt: candidate.latestAt || nowMs,
    });
  }
  return prompts;
}

export function buildViolatedUpgradeCandidates(
  ctx: Pick<WorkbenchPathContext, 'homeDir' | 'pathOpts'>,
  db: DatabaseSync,
  projectMap: ReadonlyMap<string, ResolvedProject>,
  handledFingerprints: ReadonlySet<string>,
  fileCache: Map<string, string | null>,
  v2Ctx: DistillRunContext,
): {
  readonly candidates: AssetCandidate[];
  readonly coveredFingerprints: ReadonlySet<string>;
} {
  const out: AssetCandidate[] = [];
  const coveredFingerprints = new Set<string>();
  if (!tableExists(db, 'assets')) {
    return { candidates: out, coveredFingerprints };
  }

  const cols = getTableColumns(db, 'assets');
  const selectSignalFp = cols.has('signal_fingerprint') ? ', signal_fingerprint' : '';
  const selectFinalContent = cols.has('final_content') ? ', final_content' : '';

  const rows = db
    .prepare(
      `SELECT asset_id, level, scope, project_key, title, fingerprint, target_paths_json,
              evidence_signal_ids, violation_count, last_hit_at, created_at${selectSignalFp}${selectFinalContent}
       FROM assets
       WHERE status = 'violated' AND level = 'L1_RULE'
       ORDER BY violation_count DESC, COALESCE(last_hit_at, created_at) DESC`,
    )
    .all() as readonly RawAssetRow[];

  for (const row of rows) {
    const originalAssetId = asNonEmptyString(row.asset_id);
    const originalTitle = asNonEmptyString(row.title);
    const originalFingerprint = asNonEmptyString(row.fingerprint);
    if (
      originalAssetId === undefined ||
      originalTitle === undefined ||
      originalFingerprint === undefined
    ) {
      continue;
    }

    const upgradeId = `sf_upgrade_${sha1Hex(originalAssetId).slice(0, 12)}`;
    const upgradeFingerprint = `upgrade:${originalAssetId}:${originalFingerprint}`;
    if (handledFingerprints.has(upgradeFingerprint)) {
      continue;
    }

    const rawSignalFp = asNonEmptyString(row.signal_fingerprint);
    const rescued = isRescued(v2Ctx, upgradeFingerprint, originalFingerprint, rawSignalFp);
    const cleanTitleForTrace = cleanRuleTitle(originalTitle);
    const lastHitAtForTrace =
      asFiniteNumber(row.last_hit_at) ?? asFiniteNumber(row.created_at) ?? v2Ctx.nowMs;

    if (!v2Ctx.policy.enabledDetectors.l1_violation_upgrade && !rescued) {
      pushRejectedRecord(v2Ctx, {
        atomId: upgradeId,
        detectorId: 'l1_violation_upgrade',
        fingerprint: upgradeFingerprint,
        projectName: asNonEmptyString(row.project_key) ?? 'global',
        title: `建议升维 L3：${cleanTitleForTrace}`,
        summary: `L1 规则「${cleanTitleForTrace}」复发升维`,
        filteredReasonCode: 'detector_disabled',
        filteredReason: '探测器「l1_violation_upgrade」已在当前策略中关闭',
        trace: [
          {
            gateId: 'detector_enabled',
            gateLabel: '探测器开关校验',
            outcome: 'reject',
            reason: '探测器「l1_violation_upgrade」已在当前策略中关闭',
          },
        ],
        migratedFromLegacy: isLegacyMigratedSignal(lastHitAtForTrace, v2Ctx.policyState),
        latestAt: lastHitAtForTrace,
      });
      continue;
    }

    const dismissedMem = findDismissedMemory(
      v2Ctx,
      'l1_violation_upgrade',
      upgradeFingerprint,
      originalFingerprint,
      rawSignalFp,
    );
    if (dismissedMem !== undefined) {
      pushRejectedRecord(v2Ctx, {
        atomId: upgradeId,
        detectorId: 'l1_violation_upgrade',
        fingerprint: upgradeFingerprint,
        projectName: asNonEmptyString(row.project_key) ?? 'global',
        title: `建议升维 L3：${cleanTitleForTrace}`,
        summary: `L1 规则「${cleanTitleForTrace}」复发升维`,
        filteredReasonCode: 'dismissed_negative_memory',
        filteredReason: `已记录负样本忽略记忆（${dismissedMem.reason}），不再重复推荐`,
        trace: [
          {
            gateId: 'dismissed_memory',
            gateLabel: '负样本忽略记忆屏蔽',
            outcome: 'reject',
            reason: `已记录负样本忽略记忆（${dismissedMem.reason}），不再重复推荐`,
          },
        ],
        migratedFromLegacy: isLegacyMigratedSignal(lastHitAtForTrace, v2Ctx.policyState),
        latestAt: lastHitAtForTrace,
      });
      continue;
    }

    coveredFingerprints.add(originalFingerprint);
    if (rawSignalFp !== undefined) {
      coveredFingerprints.add(rawSignalFp);
    }

    const scope: 'project' | 'global' = row.scope === 'global' ? 'global' : 'project';
    const targetPaths = parseJsonStringArray(row.target_paths_json);
    const rawProjectKey = asNonEmptyString(row.project_key);
    const resolved =
      scope === 'global'
        ? { projectName: 'global', exists: true, isCoreWorkspace: true }
        : resolveProjectCwdFromAssetRow(ctx.pathOpts, rawProjectKey, targetPaths, projectMap);

    const cleanTitle = cleanRuleTitle(originalTitle);
    let bodyText = asNonEmptyString(row.final_content) ?? cleanTitle;
    if (bodyText === cleanTitle && targetPaths[0] !== undefined) {
      const fileText = readTargetFileCached(targetPaths[0], fileCache);
      if (fileText !== null && fileText.includes(cleanTitle)) {
        bodyText = cleanTitle;
      }
    }

    const violationCount = Math.max(1, asFiniteNumber(row.violation_count) ?? 1);
    const upgradeSummary = `该已生效手册规则已复发 ${violationCount} 次，建议升维为 5ms 物理拦截`;
    const lastHitAt =
      asFiniteNumber(row.last_hit_at) ?? asFiniteNumber(row.created_at) ?? Date.now();

    const compiledEnvelope = compilePolicyDraftForCandidate(
      {
        id: upgradeId,
        title: cleanTitle,
        body: bodyText,
        recommendedTarget: 'L3_HOOK',
      },
      { allowAutoDeliveryContracts: v2Ctx.policy.autoDeliveryContractsEnabled },
    );
    const compiledBroadCheck =
      compiledEnvelope?.kind === 'commandGuard'
        ? isForbiddenBroadRegex(compiledEnvelope.rule.pattern)
        : { forbidden: false };
    const safeCompiledEnvelope = compiledBroadCheck.forbidden ? undefined : compiledEnvelope;

    const targetOptions: AssetTargetOption[] = [];
    if (safeCompiledEnvelope !== undefined) {
      const policyDraft = JSON.stringify(
        {
          kind: safeCompiledEnvelope.kind,
          rule: safeCompiledEnvelope.rule,
          examples: safeCompiledEnvelope.examples,
        },
        null,
        2,
      );
      const policyPreview = `+ 升维原因：${upgradeSummary}\n${buildPolicyPreviewDiff(safeCompiledEnvelope)}`;
      if (scope === 'project' && resolved.projectCwd !== undefined) {
        const vigilPolicyPath = vigilProjectPolicyPath(resolved.projectCwd, ctx.pathOpts);
        const repoPolicyPath = join(resolved.projectCwd, '.agentpulse', 'rules.json');
        targetOptions.push(
          {
            id: 'vigil:policy:project',
            label: 'Vigil 私密硬门禁（不脏 Git · 自动生效）',
            exportKind: 'l3_hook',
            targetPath: vigilPolicyPath,
            displayTargetPath: formatDisplayPath(vigilPolicyPath, ctx.homeDir),
            writeMode: 'append',
            draftContent: policyDraft,
            previewDiff: policyPreview,
            canWrite: true,
          },
          {
            id: 'repo:policy',
            label: '团队仓库 .agentpulse/rules.json（团队共享 · 写入 Git）',
            exportKind: 'l3_hook',
            targetPath: repoPolicyPath,
            displayTargetPath: `${resolved.projectName}/.agentpulse/rules.json`,
            writeMode: 'append',
            draftContent: policyDraft,
            previewDiff: policyPreview,
            canWrite: true,
          },
        );
      } else {
        const globalPolicyPath = join(ctx.homeDir, '.agentpulse', 'rules.json');
        targetOptions.push({
          id: 'global:policy',
          label: '全局硬门禁 · rules.json',
          exportKind: 'l3_hook',
          targetPath: globalPolicyPath,
          displayTargetPath: '~/.agentpulse/rules.json',
          writeMode: 'append',
          draftContent: policyDraft,
          previewDiff: policyPreview,
          canWrite: true,
        });
      }
    } else {
      const fallbackDraft = JSON.stringify(
        {
          kind: 'commandGuard',
          rule: {
            id: `sf-guard-${upgradeId.replace(/^sf_upgrade_/u, '')}`,
            pattern: '',
            action: 'deny',
            reason: cleanTitle,
            source: 'smartflow',
            assetId: upgradeId,
          },
        },
        null,
        2,
      );
      const fallbackPreview = `+ 升维原因：${upgradeSummary}\n+ 请点击「AI 复核」或手动补全 L3 拦截规则 JSON 后晋升`;
      if (scope === 'project' && resolved.projectCwd !== undefined) {
        const vigilPolicyPath = vigilProjectPolicyPath(resolved.projectCwd, ctx.pathOpts);
        targetOptions.push({
          id: 'vigil:policy:project',
          label: 'Vigil 私密硬门禁（需补全拦截规则）',
          exportKind: 'l3_hook',
          targetPath: vigilPolicyPath,
          displayTargetPath: formatDisplayPath(vigilPolicyPath, ctx.homeDir),
          writeMode: 'append',
          draftContent: fallbackDraft,
          previewDiff: fallbackPreview,
          canWrite: false,
        });
      } else {
        const globalPolicyPath = join(ctx.homeDir, '.agentpulse', 'rules.json');
        targetOptions.push({
          id: 'global:policy',
          label: '全局硬门禁 · rules.json（需补全拦截规则）',
          exportKind: 'l3_hook',
          targetPath: globalPolicyPath,
          displayTargetPath: '~/.agentpulse/rules.json',
          writeMode: 'append',
          draftContent: fallbackDraft,
          previewDiff: fallbackPreview,
          canWrite: false,
        });
      }
    }

    const primaryOption = targetOptions[0]!;
    const evidences: AssetEvidenceSnippet[] = [
      {
        id: originalAssetId,
        timestamp: lastHitAt,
        quote: upgradeSummary,
        contextNote: `${resolved.projectName} · L1 已复发 ${violationCount} 次`,
      },
    ];
    const title = `建议升维 L3：${cleanTitle}`;
    const sourceDigest = computeCandidateSourceDigest(
      title,
      primaryOption.draftContent,
      evidences,
      { exportKind: 'l3_hook', scope },
    );

    const decisionTrace: GateDecisionStep[] = [
      {
        gateId: 'detector_enabled',
        gateLabel: '探测器开关校验',
        outcome: 'pass',
        reason: '探测器「l1_violation_upgrade」已启用',
      },
      ...(rescued
        ? [
            {
              gateId: 'user_rescue',
              gateLabel: '用户手动捞回',
              outcome: 'pass' as const,
              reason: '已由用户在「已筛除记录」中一键捞回',
            },
          ]
        : []),
      {
        gateId: 'recurrence',
        gateLabel: '复发频次与稳定性闸门',
        outcome: 'pass',
        reason: `已生效 L1 规则复发 ${violationCount} 次，满足升维条件`,
      },
    ];

    out.push({
      id: upgradeId,
      fingerprint: upgradeFingerprint,
      rawSignalFingerprint: rawSignalFp ?? originalFingerprint,
      source: 'mined_signal',
      tier: scope === 'global' ? 'global_stage' : 'repo_rule',
      exportKind: 'l3_hook',
      scope,
      projectName: resolved.projectName,
      ...(scope === 'project' && (resolved.projectKey ?? rawProjectKey) !== undefined
        ? { projectKey: resolved.projectKey ?? rawProjectKey }
        : {}),
      ...(resolved.projectCwd === undefined ? {} : { projectCwd: resolved.projectCwd }),
      categoryLabel: '规则升维 · L3 拦截',
      title,
      draftContent: primaryOption.draftContent,
      targetPath: primaryOption.targetPath,
      displayTargetPath: primaryOption.displayTargetPath,
      writeMode: primaryOption.writeMode,
      previewDiff: primaryOption.previewDiff,
      canWrite: primaryOption.canWrite,
      targetOptions,
      hitCount: violationCount,
      distinctSessionCount: violationCount,
      totalFollowupTokens: 0,
      confidence: 0.98,
      latestAt: lastHitAt,
      evidences,
      sourceDigest,
      violatedAssetId: originalAssetId,
      violationCount,
      detectorId: 'l1_violation_upgrade',
      detectorLabel: DETECTOR_LABELS.l1_violation_upgrade,
      decisionTrace,
      ...(compiledBroadCheck.forbidden
        ? { downgradedFromL3Reason: compiledBroadCheck.reason }
        : {}),
      triggeredInLiveFlow: false,
    });
  }

  return { candidates: out, coveredFingerprints };
}

export function buildClusterCandidate(
  ctx: Pick<WorkbenchPathContext, 'homeDir' | 'pathOpts'>,
  cluster: ReturnType<typeof clusterInteractionVerdicts>['clusters'][number],
  config: SmartFlowConfig,
  projectMap: ReadonlyMap<string, ResolvedProject>,
  handledFingerprints: ReadonlySet<string>,
  fileCache: Map<string, string | null>,
  globalCorpus: CorpusPool,
  projectCorpusCache: Map<string, CorpusPool>,
  v2Ctx: DistillRunContext,
  originModel?: string,
): AssetCandidate | undefined {
  const fingerprint = `cluster:${cluster.clusterKey}`;
  if (handledFingerprints.has(fingerprint)) {
    return undefined;
  }

  const id = `sf_cluster_${sha1Hex(fingerprint).slice(0, 12)}`;
  const distinctOriginProjectKeys = [
    ...new Set(
      cluster.evidences
        .map((ev) => asNonEmptyString(ev.projectKey))
        .filter((pk): pk is string => pk !== undefined && pk !== 'unknown' && pk !== 'global'),
    ),
  ];
  const forceOriginProject = distinctOriginProjectKeys.length === 1;
  const scope: 'project' | 'global' = forceOriginProject
    ? 'project'
    : cluster.tier === 'global_stage' || cluster.scopeKey === 'global'
      ? 'global'
      : 'project';
  const effectiveScopeKey = forceOriginProject
    ? distinctOriginProjectKeys[0]!
    : cluster.scopeKey;
  const effectiveTier = forceOriginProject
    ? cluster.tier === 'global_stage'
      ? 'repo_rule'
      : cluster.tier
    : cluster.tier;

  const resolved: ResolvedProject =
    scope === 'global'
      ? { projectName: 'global', exists: true, isCoreWorkspace: true }
      : resolveProject(effectiveScopeKey, projectMap);
  const projectName = scope === 'global' ? 'global' : resolved.projectName;
  const rescued = isRescued(v2Ctx, fingerprint, cluster.clusterKey);
  const trace: GateDecisionStep[] = [];

  if (!v2Ctx.policy.enabledDetectors.semantic_correction && !rescued) {
    const step: GateDecisionStep = {
      gateId: 'detector_enabled',
      gateLabel: '探测器开关校验',
      outcome: 'reject',
      reason: '探测器「semantic_correction」已在当前策略中关闭',
    };
    pushRejectedRecord(v2Ctx, {
      atomId: id,
      detectorId: 'semantic_correction',
      fingerprint,
      projectName,
      title: cluster.humanSummary,
      summary: cluster.draftContent,
      filteredReasonCode: 'detector_disabled',
      filteredReason: step.reason,
      trace: [step],
      migratedFromLegacy: isLegacyMigratedSignal(cluster.latestTimestamp, v2Ctx.policyState),
      latestAt: cluster.latestTimestamp,
    });
    return undefined;
  }
  trace.push({
    gateId: 'detector_enabled',
    gateLabel: '探测器开关校验',
    outcome: 'pass',
    reason: '探测器「semantic_correction」已启用',
  });

  // Gate 2: Living Core Repo Gate
  if (scope === 'project' && (!resolved.isCoreWorkspace || resolved.projectCwd === undefined)) {
    if (!rescued) {
      const step: GateDecisionStep = {
        gateId: 'core_project',
        gateLabel: '核心项目与作用域闸门',
        outcome: 'reject',
        reason: `项目「${projectName}」不在核心工作区或本地仓库路径不存在`,
      };
      pushRejectedRecord(v2Ctx, {
        atomId: id,
        detectorId: 'semantic_correction',
        fingerprint,
        projectName,
        title: cluster.humanSummary,
        summary: cluster.draftContent,
        filteredReasonCode: 'non_core_project',
        filteredReason: step.reason,
        trace: [...trace, step],
        migratedFromLegacy: isLegacyMigratedSignal(cluster.latestTimestamp, v2Ctx.policyState),
        latestAt: cluster.latestTimestamp,
      });
      return undefined;
    }
  }
  trace.push({
    gateId: 'core_project',
    gateLabel: '核心项目与作用域闸门',
    outcome: 'pass',
    reason: scope === 'global' ? '全局作用域规则直接放行' : `项目「${projectName}」属于核心工作区`,
  });

  if (isOneOffTaskCluster(cluster) && !rescued) {
    const step: GateDecisionStep = {
      gateId: 'noise_filter',
      gateLabel: '噪音与日常开发循环过滤',
      outcome: 'reject',
      reason: '识别为一次性单号/临时提交片段，过滤为非通用规则',
    };
    pushRejectedRecord(v2Ctx, {
      atomId: id,
      detectorId: 'semantic_correction',
      fingerprint,
      projectName,
      title: cluster.humanSummary,
      summary: cluster.draftContent,
      filteredReasonCode: 'one_off_task_chatter',
      filteredReason: step.reason,
      trace: [...trace, step],
      migratedFromLegacy: isLegacyMigratedSignal(cluster.latestTimestamp, v2Ctx.policyState),
      latestAt: cluster.latestTimestamp,
    });
    return undefined;
  }
  trace.push({
    gateId: 'noise_filter',
    gateLabel: '噪音与日常开发循环过滤',
    outcome: 'pass',
    reason: '通过一次性任务与噪音过滤',
  });

  const dismissedMem = findDismissedMemory(
    v2Ctx,
    'semantic_correction',
    fingerprint,
    cluster.clusterKey,
  );
  if (dismissedMem !== undefined) {
    const step: GateDecisionStep = {
      gateId: 'dismissed_memory',
      gateLabel: '负样本忽略记忆屏蔽',
      outcome: 'reject',
      reason: `你曾将该类候选标记为“${dismissedMem.reason}”，跨版本屏蔽不再反复打扰`,
    };
    pushRejectedRecord(v2Ctx, {
      atomId: id,
      detectorId: 'semantic_correction',
      fingerprint,
      projectName,
      title: cluster.humanSummary,
      summary: cluster.draftContent,
      filteredReasonCode: 'dismissed_negative_memory',
      filteredReason: step.reason,
      trace: [...trace, step],
      migratedFromLegacy: isLegacyMigratedSignal(cluster.latestTimestamp, v2Ctx.policyState),
      latestAt: cluster.latestTimestamp,
    });
    return undefined;
  }
  trace.push({
    gateId: 'dismissed_memory',
    gateLabel: '负样本忽略记忆屏蔽',
    outcome: 'pass',
    reason: '未命中历史忽略负样本记忆',
  });

  const minClusterConfidence = v2Ctx.policy.strictness === 'strict' ? 0.80 : 0.72;
  if (cluster.avgConfidence < minClusterConfidence && !rescued) {
    const step: GateDecisionStep = {
      gateId: 'semantic_judge',
      gateLabel: '分层语义裁决闸门',
      outcome: 'reject',
      reason: `语义裁决簇置信度不足（${cluster.avgConfidence.toFixed(2)} < ${minClusterConfidence.toFixed(2)}，当前模式 ${v2Ctx.policy.strictness}）`,
    };
    pushRejectedRecord(v2Ctx, {
      atomId: id,
      detectorId: 'semantic_correction',
      fingerprint,
      projectName,
      title: cluster.humanSummary,
      summary: cluster.draftContent,
      filteredReasonCode: 'semantic_low_confidence',
      filteredReason: step.reason,
      trace: [...trace, step],
      migratedFromLegacy: isLegacyMigratedSignal(cluster.latestTimestamp, v2Ctx.policyState),
      latestAt: cluster.latestTimestamp,
    });
    return undefined;
  }

  trace.push({
    gateId: 'semantic_judge',
    gateLabel: '分层语义裁决闸门',
    outcome: 'pass',
    reason: `已有高价值语义裁决簇（置信度 ${cluster.avgConfidence.toFixed(2)}，命中 ${cluster.hitCount} 次）`,
  });

  // Gate 3: Recurrence & Explicit Invariant Gate
  if (!passesRecurrenceOrInvariantGate(cluster, v2Ctx.policy.strictness) && !rescued) {
    const step: GateDecisionStep = {
      gateId: 'recurrence',
      gateLabel: '复现频次与稳定性闸门',
      outcome: 'reject',
      reason: `仅在 ${cluster.distinctSessionCount} 个会话出现（hit=${cluster.hitCount}），未达到复现或强边界阈值`,
    };
    pushRejectedRecord(v2Ctx, {
      atomId: id,
      detectorId: 'semantic_correction',
      fingerprint,
      projectName,
      title: cluster.humanSummary,
      summary: cluster.draftContent,
      filteredReasonCode: 'insufficient_recurrence',
      filteredReason: step.reason,
      trace: [...trace, step],
      migratedFromLegacy: isLegacyMigratedSignal(cluster.latestTimestamp, v2Ctx.policyState),
      latestAt: cluster.latestTimestamp,
    });
    return undefined;
  }
  trace.push({
    gateId: 'recurrence',
    gateLabel: '复现频次与稳定性闸门',
    outcome: 'pass',
    reason: rescued
      ? '已由用户从「已筛除记录」手动捞回'
      : `已在 ${cluster.distinctSessionCount} 个独立会话复现（共 ${cluster.hitCount} 次）`,
  });

  if (scope === 'project' && resolved.projectCwd === undefined) {
    return undefined;
  }

  const categoryLabel = CATEGORY_LABELS[cluster.category] ?? '沉淀规范';
  const queryText = `${cluster.humanSummary} ${cluster.draftContent} ${cluster.canonicalTopic}`;

  const matchedRulebook =
    scope === 'project' ? findMatchingRulebook(ctx.homeDir, resolved.projectCwd, config) : undefined;

  // Gate 4: Full Existing Corpus Deduplication (256KB full-file scan)
  const corpus =
    scope === 'global'
      ? globalCorpus
      : getProjectCorpus(
          ctx.homeDir,
          ctx.pathOpts,
          resolved.projectCwd!,
          matchedRulebook,
          fileCache,
          projectCorpusCache,
        );
  if (isCoveredByCorpus(queryText, id, cluster.humanSummary, corpus) && !rescued) {
    const step: GateDecisionStep = {
      gateId: 'corpus_dedupe',
      gateLabel: '全量既有规则语料去重',
      outcome: 'reject',
      reason: '已被既有规则文档（AGENTS.md / 托管手册 / Skill）覆盖，跳过重复推荐',
    };
    pushRejectedRecord(v2Ctx, {
      atomId: id,
      detectorId: 'semantic_correction',
      fingerprint,
      projectName,
      title: cluster.humanSummary,
      summary: cluster.draftContent,
      filteredReasonCode: 'duplicate_existing_rule',
      filteredReason: step.reason,
      trace: [...trace, step],
      migratedFromLegacy: isLegacyMigratedSignal(cluster.latestTimestamp, v2Ctx.policyState),
      latestAt: cluster.latestTimestamp,
    });
    return undefined;
  }
  trace.push({
    gateId: 'corpus_dedupe',
    gateLabel: '全量既有规则语料去重',
    outcome: 'pass',
    reason: '全量检索既有规则语料未发现重复条款',
  });

  const topic = mapCategoryToTopic(cluster.category);
  let downgradedFromL3Reason: string | undefined;
  const targetOptions =
    scope === 'global'
      ? buildGlobalTargetOptions(ctx, {
          id,
          title: cluster.humanSummary,
          body: cluster.draftContent,
          canonicalTopic: cluster.canonicalTopic,
          topic,
          recommendedTarget: cluster.recommendedTarget,
          allowAutoDeliveryContracts: v2Ctx.policy.autoDeliveryContractsEnabled,
          onBroadRegexDowngrade: (reason) => {
            downgradedFromL3Reason = reason;
          },
        })
      : buildProjectTargetOptions(ctx, {
          id,
          title: cluster.humanSummary,
          body: cluster.draftContent,
          canonicalTopic: cluster.canonicalTopic,
          topic,
          recommendedTarget: cluster.recommendedTarget,
          allowAutoDeliveryContracts: v2Ctx.policy.autoDeliveryContractsEnabled,
          onBroadRegexDowngrade: (reason) => {
            downgradedFromL3Reason = reason;
          },
          projectName,
          projectCwd: resolved.projectCwd!,
          matchedRulebook,
          queryText,
          fileCache,
        });

  const primaryOption = targetOptions[0];
  if (primaryOption === undefined) {
    return undefined;
  }

  if (
    scope === 'global' &&
    primaryOption.exportKind === 'l1_rule' &&
    overlapsL0EfficiencyPlaybook(queryText)
  ) {
    return undefined;
  }

  if (isAlreadyExported(primaryOption.targetPath, id, cluster.humanSummary, fileCache)) {
    return undefined;
  }

  const evidences: AssetEvidenceSnippet[] = cluster.evidences
    .slice(0, 6)
    .map((ev) => ({
      id: ev.episodeId,
      timestamp: ev.timestamp,
      quote: clipText(collapseWs(ev.userText), 200),
      contextNote: ev.featureKey ? `${projectName}/${ev.featureKey}` : projectName,
    }));
  const sourceDigest = computeCandidateSourceDigest(
    cluster.humanSummary,
    primaryOption.draftContent,
    evidences,
    { exportKind: primaryOption.exportKind, scope },
  );

  return {
    id,
    fingerprint,
    source: 'verdict_cluster',
    tier: effectiveTier,
    exportKind: primaryOption.exportKind,
    scope,
    projectName,
    ...(scope === 'project' && (resolved.projectKey ?? effectiveScopeKey) !== undefined
      ? { projectKey: resolved.projectKey ?? effectiveScopeKey }
      : {}),
    ...(resolved.projectCwd === undefined ? {} : { projectCwd: resolved.projectCwd }),
    ...(cluster.featureKey === undefined ? {} : { featureKey: cluster.featureKey }),
    categoryLabel,
    title: cluster.humanSummary,
    draftContent: primaryOption.draftContent,
    targetPath: primaryOption.targetPath,
    displayTargetPath: primaryOption.displayTargetPath,
    writeMode: primaryOption.writeMode,
    previewDiff: primaryOption.previewDiff,
    canWrite: primaryOption.canWrite,
    targetOptions,
    hitCount: cluster.hitCount,
    distinctSessionCount: cluster.distinctSessionCount,
    totalFollowupTokens: cluster.totalFollowupBurnTokens,
    confidence: cluster.avgConfidence,
    latestAt: cluster.latestTimestamp,
    evidences,
    sourceDigest,
    detectorId: 'semantic_correction',
    detectorLabel: DETECTOR_LABELS.semantic_correction,
    decisionTrace: trace,
    ...(downgradedFromL3Reason === undefined ? {} : { downgradedFromL3Reason }),
    ...(originModel === undefined ? {} : { originModel }),
    triggeredInLiveFlow: false,
  };
}

export function buildVerdictCandidates(
  ctx: Pick<WorkbenchPathContext, 'homeDir' | 'pathOpts'>,
  db: DatabaseSync,
  config: SmartFlowConfig,
  projectMap: ReadonlyMap<string, ResolvedProject>,
  handledFingerprints: ReadonlySet<string>,
  fileCache: Map<string, string | null>,
  globalCorpus: CorpusPool,
  projectCorpusCache: Map<string, CorpusPool>,
  v2Ctx: DistillRunContext,
): AssetCandidate[] {
  if (!tableExists(db, 'interaction_verdicts')) {
    return [];
  }

  const rows = db
    .prepare('SELECT * FROM interaction_verdicts ORDER BY created_at DESC LIMIT 1000')
    .all() as readonly Record<string, unknown>[];

  const verdicts: InteractionVerdict[] = [];
  const episodeModelMap = new Map<string, string>();
  for (const row of rows) {
    const verdict = rowToInteractionVerdict(row);
    if (verdict !== undefined) {
      verdicts.push(verdict);
      if (verdict.modelId !== 'unknown' && verdict.modelId.trim().length > 0) {
        episodeModelMap.set(verdict.episodeId, verdict.modelId.trim());
      }
    }
  }
  if (verdicts.length === 0) {
    return [];
  }

  const report = clusterInteractionVerdicts(verdicts);
  const out: AssetCandidate[] = [];

  for (const cluster of report.clusters) {
    // Gate 1: Remove short-lived feature briefs & one-off task chatter
    if (cluster.tier === 'feature_brief' || cluster.recommendedTarget === 'FEATURE_BRIEF') {
      continue;
    }

    let originModel: string | undefined;
    for (const epId of cluster.episodeIds) {
      const mapped = episodeModelMap.get(epId);
      if (mapped !== undefined) {
        originModel = mapped;
        break;
      }
    }

    const candidate = buildClusterCandidate(
      ctx,
      cluster,
      config,
      projectMap,
      handledFingerprints,
      fileCache,
      globalCorpus,
      projectCorpusCache,
      v2Ctx,
      originModel,
    );
    if (candidate !== undefined) {
      out.push(candidate);
    }
  }

  return out;
}

export function rankAndCapCandidates(candidates: readonly AssetCandidate[]): AssetCandidate[] {
  const sorted = [...candidates].sort(
    (a, b) =>
      candidateScore(b) - candidateScore(a) ||
      b.latestAt - a.latestAt ||
      a.id.localeCompare(b.id),
  );
  if (sorted.length <= MAX_CANDIDATES) {
    return sorted;
  }

  const selected: AssetCandidate[] = [];
  const selectedIds = new Set<string>();
  const byBucket = new Map<string, AssetCandidate[]>();
  for (const item of sorted) {
    const key = item.scope === 'global' ? 'global' : item.projectName;
    const list = byBucket.get(key) ?? [];
    list.push(item);
    byBucket.set(key, list);
  }

  // Stratified round-robin up to 6 top items per project/global so no single busy repo starves others
  const bucketQueues = [...byBucket.values()];
  for (let round = 0; round < 6 && selected.length < MAX_CANDIDATES; round += 1) {
    for (const queue of bucketQueues) {
      if (selected.length >= MAX_CANDIDATES) {
        break;
      }
      const item = queue[round];
      if (item !== undefined && !selectedIds.has(item.id)) {
        selected.push(item);
        selectedIds.add(item.id);
      }
    }
  }

  for (const item of sorted) {
    if (selected.length >= MAX_CANDIDATES) {
      break;
    }
    if (!selectedIds.has(item.id)) {
      selected.push(item);
      selectedIds.add(item.id);
    }
  }

  return selected.sort(
    (a, b) =>
      candidateScore(b) - candidateScore(a) ||
      b.latestAt - a.latestAt ||
      a.id.localeCompare(b.id),
  );
}

export function loadRecentReplayInvocationSamples(
  db: DatabaseSync,
  nowMs: number = Date.now(),
): ReplayInvocationSample[] | undefined {
  if (!tableExists(db, 'tool_invocations')) {
    return undefined;
  }
  try {
    const tiCols = getTableColumns(db, 'tool_invocations');
    if (!tiCols.has('timestamp')) {
      return [];
    }
    const hasSessions = tableExists(db, 'sessions') && tiCols.has('session_id');
    const sinceMs = nowMs - DEFAULT_SHADOW_REPLAY_WINDOW_DAYS * MS_PER_DAY;
    const sinceSec = Math.floor(sinceMs / 1000);
    const tiFields = [
      tiCols.has('tool_name') ? 'ti.tool_name' : 'NULL AS tool_name',
      tiCols.has('action_kind') ? 'ti.action_kind' : 'NULL AS action_kind',
      tiCols.has('raw_command')
        ? 'SUBSTR(ti.raw_command, 1, 512) AS raw_command'
        : 'NULL AS raw_command',
      tiCols.has('cmd_skeleton')
        ? 'SUBSTR(ti.cmd_skeleton, 1, 256) AS cmd_skeleton'
        : 'NULL AS cmd_skeleton',
      tiCols.has('primary_target') ? 'ti.primary_target' : 'NULL AS primary_target',
      tiCols.has('error_snippet')
        ? 'SUBSTR(ti.error_snippet, 1, 256) AS error_snippet'
        : 'NULL AS error_snippet',
      tiCols.has('is_error') ? 'ti.is_error' : '0 AS is_error',
      'ti.timestamp',
      hasSessions ? 's.project_key' : 'NULL AS project_key',
    ];
    const joinClause = hasSessions ? 'LEFT JOIN sessions s ON s.session_id = ti.session_id' : '';
    const rows = db
      .prepare(
        `SELECT ${tiFields.join(', ')}
         FROM tool_invocations ti
         ${joinClause}
         WHERE (ti.timestamp >= ? OR (ti.timestamp < 100000000000 AND ti.timestamp >= ?))
         ORDER BY ti.timestamp DESC
         LIMIT 8000`,
      )
      .all(sinceMs, sinceSec) as readonly RawShadowReplayInvocationRow[];

    return rows.map((row) => ({
      toolName: asNonEmptyString(row.tool_name) ?? '',
      actionKind: asNonEmptyString(row.action_kind) ?? '',
      rawCommand: asNonEmptyString(row.raw_command) ?? null,
      cmdSkeleton: asNonEmptyString(row.cmd_skeleton) ?? null,
      primaryTarget: asNonEmptyString(row.primary_target) ?? null,
      errorSnippet: asNonEmptyString(row.error_snippet) ?? null,
      isError: (asFiniteNumber(row.is_error) ?? 0) !== 0 || row.is_error === true,
      projectKey: asNonEmptyString(row.project_key) ?? null,
      timestamp: asFiniteNumber(row.timestamp) ?? 0,
    }));
  } catch {
    return undefined;
  }
}

/**
 * 事前 30 天历史日志「影子回放（Shadow Replay）」（纯确定性 0-Token）。
 * 仅在 `rankAndCapCandidates` 收敛到最终展示候选集之后执行一次批量只读查询，
 * 避免 N+1 SQL；表缺失或查询异常时严格 fail-open 原样返回。
 */
export function attachShadowReplay(
  db: DatabaseSync,
  candidates: readonly AssetCandidate[],
  preloadedSamples?: readonly ReplayInvocationSample[] | null,
  nowMs: number = Date.now(),
): AssetCandidate[] {
  if (candidates.length === 0) {
    return [];
  }

  let samples: readonly ReplayInvocationSample[];
  if (preloadedSamples === null) {
    return [...candidates];
  } else if (preloadedSamples !== undefined) {
    samples = preloadedSamples;
  } else {
    const loaded = loadRecentReplayInvocationSamples(db, nowMs);
    if (loaded === undefined) {
      return [...candidates];
    }
    samples = loaded;
  }

  return candidates.map((candidate) => {
    const matcher = extractCandidateReplayMatcher(candidate);
    const isDeliveryContract =
      candidate.id.startsWith('sf_contract_') ||
      /"kind"\s*:\s*"deliveryContract"/u.test(candidate.draftContent);
    const isSkillAutomation = candidate.exportKind === 'l2_skill';

    let l3CommandGuardPattern: string | undefined;
    if (candidate.exportKind === 'l3_hook' && !isDeliveryContract) {
      try {
        const parsedDraft = JSON.parse(candidate.draftContent) as Record<string, unknown>;
        if (parsedDraft.kind === 'commandGuard') {
          const ruleObj = asRecord(parsedDraft.rule);
          const pat = asNonEmptyString(ruleObj?.pattern);
          if (pat !== undefined) {
            l3CommandGuardPattern = pat;
          }
        }
      } catch {
        // Ignore non-JSON drafts
      }
    }

    if (l3CommandGuardPattern !== undefined) {
      const historyCommands: HistoricalCommandSample[] = [];
      for (const inv of samples) {
        const scopeMatches =
          candidate.scope === 'global' ||
          (candidate.projectKey !== undefined && inv.projectKey === candidate.projectKey);
        if (!scopeMatches) {
          continue;
        }
        const command = (inv.rawCommand ?? inv.cmdSkeleton ?? '').trim();
        if (command.length === 0) {
          continue;
        }
        historyCommands.push({
          command,
          failed: inv.isError,
          ...(inv.projectKey ? { projectKey: inv.projectKey } : {}),
          timestamp: inv.timestamp,
        });
      }

      const draftForReplay: CompiledAtomDraft = {
        atomId: candidate.id,
        detectorId: candidate.detectorId ?? 'approval_reject_exact',
        fingerprint: candidate.rawSignalFingerprint ?? candidate.fingerprint,
        targetLayer: 'L3',
        scope: candidate.scope,
        ...(candidate.projectKey === undefined ? {} : { projectKey: candidate.projectKey }),
        projectName: candidate.projectName,
        title: candidate.title,
        draftContent: candidate.draftContent,
        policyRule: {
          kind: 'command_guard',
          action: 'confirm',
          pattern: l3CommandGuardPattern,
          reason: candidate.title,
          displayTitle: candidate.title,
          exactBoundarySummary: l3CommandGuardPattern,
        },
        evidence: [],
        distinctSessions: candidate.distinctSessionCount,
        totalOccurrences: candidate.hitCount,
        latestAt: candidate.latestAt,
        trace: candidate.decisionTrace ?? [],
      };

      const honest = verifyWithHonestShadowReplay(
        draftForReplay,
        historyCommands,
        DEFAULT_SHADOW_REPLAY_WINDOW_DAYS,
      );
      const estimatedAvoidedTokens =
        honest.verified && candidate.totalFollowupTokens > 0
          ? candidate.totalFollowupTokens
          : 0;
      const baseSummary = buildShadowReplaySummary({
        windowDays: honest.windowDays,
        scannedInvocations: honest.scannedCommands,
        matchedFailureCount: honest.matchedPastIncidents,
        potentialFalsePositiveCount: honest.potentialFalsePositives,
        estimatedAvoidedTokens,
        sampleMatches: honest.sampleHits,
        replayKind: 'guard',
      });
      const honestHeadline = honest.overBroadWarning
        ? honest.overBroadWarning
        : !honest.verified
          ? `历史暂未搜到同类命令（已扫描 ${honest.scannedCommands} 条），启用后进入观察期`
          : baseSummary.headline;
      const shadowReplay = {
        ...baseSummary,
        verified: honest.verified,
        headline: honestHeadline,
        ...(honest.sampleFalsePositives.length > 0
          ? { sampleFalsePositives: honest.sampleFalsePositives }
          : {}),
        ...(honest.overBroadWarning === undefined
          ? {}
          : { overBroadWarning: honest.overBroadWarning }),
      };
      return {
        ...candidate,
        shadowReplay,
        ...(honest.overBroadWarning === undefined
          ? {}
          : { overBroadWarning: honest.overBroadWarning }),
      };
    }

    let scannedInvocations = 0;
    let matchedFailureCount = 0;
    let potentialFalsePositiveCount = 0;
    const failureSamples: string[] = [];
    const nonFailureSamples: string[] = [];

    for (const inv of samples) {
      const scopeMatches =
        candidate.scope === 'global' ||
        (candidate.projectKey !== undefined && inv.projectKey === candidate.projectKey);
      if (!scopeMatches) {
        continue;
      }
      scannedInvocations += 1;

      const match = matchesInvocationForReplay(matcher, inv);
      if (!match.matched) {
        continue;
      }

      if (isSkillAutomation || isDeliveryContract) {
        // L2 可执行脚本替代的是高频手工命令流，自动交付契约守护的是该仓真实校验命令：
        // 历史中每一次命中的命令执行（无论成功或报错）都是正样本，不构成阻断误伤。
        matchedFailureCount += 1;
        if (match.sampleText !== undefined && failureSamples.length < 6) {
          failureSamples.push(match.sampleText);
        }
      } else if (inv.isError) {
        matchedFailureCount += 1;
        if (match.sampleText !== undefined && failureSamples.length < 6) {
          failureSamples.push(match.sampleText);
        }
      } else if (candidate.exportKind === 'l3_hook') {
        // 关键产品区分：只有对 `l3_hook` 硬拦截规则（非交付契约），正常成功调用被命中才算真正的“潜在误伤 False Positive”。
        // 对于 `l1_rule` / `l2_skill` / `feature_brief`，它们属于参考规范、可复用技能或需求简报，
        // 并不物理阻断工具调用，正常成功命中属于预期适用场景，不应计入误杀率或误报 `noisy`。
        potentialFalsePositiveCount += 1;
        if (match.sampleText !== undefined && nonFailureSamples.length < 4) {
          nonFailureSamples.push(match.sampleText);
        }
      }
    }

    const sampleMatches: string[] = [...failureSamples];
    const verified = matchedFailureCount > 0;
    const estimatedAvoidedTokens =
      verified && candidate.totalFollowupTokens > 0
        ? candidate.totalFollowupTokens
        : 0;

    const baseSummary = buildShadowReplaySummary({
      windowDays: DEFAULT_SHADOW_REPLAY_WINDOW_DAYS,
      scannedInvocations,
      matchedFailureCount,
      potentialFalsePositiveCount,
      estimatedAvoidedTokens,
      sampleMatches,
      replayKind: isDeliveryContract
        ? 'delivery_contract'
        : isSkillAutomation
          ? 'skill_automation'
          : 'guard',
    });

    const sampleFalsePositives = nonFailureSamples.slice(0, 3);
    let overBroadWarning: string | undefined;
    if (
      candidate.exportKind === 'l3_hook' &&
      !isDeliveryContract &&
      potentialFalsePositiveCount >= 2 &&
      (baseSummary.falsePositiveRate ?? 0) > 0.30
    ) {
      const fpPct = Math.round((baseSummary.falsePositiveRate ?? 0) * 100);
      overBroadWarning = `历史正常命令中有 ${potentialFalsePositiveCount} 条会被误拦（误伤率 ${fpPct}%），不建议直接启用，请先收窄规则边界`;
    }

    const honestHeadline = overBroadWarning
      ? overBroadWarning
      : !verified
        ? `历史暂未搜到同类命令（已扫描 ${scannedInvocations} 条），启用后进入观察期`
        : baseSummary.headline;

    const shadowReplay = {
      ...baseSummary,
      verified,
      headline: honestHeadline,
      ...(sampleFalsePositives.length > 0 ? { sampleFalsePositives } : {}),
      ...(overBroadWarning === undefined ? {} : { overBroadWarning }),
    };

    return {
      ...candidate,
      shadowReplay,
      ...(overBroadWarning === undefined ? {} : { overBroadWarning }),
    };
  });
}
