import { collapse, errorMessage } from './session-helpers.js';
import type {
  AssetAiReview,
  AssetCandidate,
  AssetDecisionRequest,
  AssetDecisionResult,
  AssetExportKind,
  AssetWorkbenchSnapshot,
  LegacyAssetAuditCode,
} from '../../domain/types.js';
import type {
  ApprovalAuditSnapshot,
  AssetReviewContext,
  AssetReviewerPort,
  AssetWorkbenchPort,
  IpcServerHandlers,
  IpcServerMessage,
} from '../../ports/index.js';

export type AssetWorkbenchSyncExtension = {
  reconcileDiskTruth?(): {
    readonly archivedAssetIds: readonly string[];
  };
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
};

export interface DistillIpcHandlersContext {
  readonly getAssetWorkbench: () => AssetWorkbenchPort | undefined;
  readonly getActiveAssetReviewer: () => AssetReviewerPort | undefined;
  readonly hasActiveSemanticJudge: () => boolean;
  readonly getAssetCandidatesCache: () => readonly AssetCandidate[];
  readonly getAssetWorkbenchSnapshotCache: () => AssetWorkbenchSnapshot | undefined;
  readonly refreshAssetCandidates: () => void;
  readonly refreshAssetWorkbenchSnapshotCache: () => void;
  readonly refreshAssetWorkbenchSnapshotIncremental: (mutation?: {
    readonly removedCandidateId?: string;
    readonly restoredAssetId?: string;
    readonly pruneCoveredSkills?: boolean;
    readonly refreshObservability?: boolean;
  }) => void;
  readonly broadcastAssetCandidatesUpdate: (lastDecision?: AssetDecisionResult) => void;
  readonly broadcastIpc: (message: IpcServerMessage) => void;
  readonly broadcastLlmUsageAuditUpdate: () => void;
  readonly broadcastProjectRetrospectiveSnapshot: () => void;
  readonly markAssetDisabledInRetrospectiveReports: (assetId: string) => boolean;
  readonly buildApprovalAuditSnapshot: () => ApprovalAuditSnapshot;
  readonly refreshManagedArtifacts: () => Promise<unknown>;
  readonly recomputeAllWorkspacePolicies: () => void;
  readonly invalidateContextAblationCache?: () => void;
  readonly scheduleContextAblationRefresh?: () => void;
  readonly onBeforeDistillScan?: () => Promise<void> | void;
  readonly executeSemanticJudgePass: (options?: {
    readonly force?: boolean;
    readonly manual?: boolean;
    readonly liveTrigger?: boolean;
    readonly maxItems?: number;
  }) => Promise<{
    readonly snapshot: AssetWorkbenchSnapshot | undefined;
    readonly judgedCount: number;
    readonly newCandidateCount: number;
    readonly pendingCount: number;
    readonly remainingPendingCount: number;
    readonly modelId?: string;
  }>;
  readonly trace: (event: string, data?: Readonly<Record<string, unknown>>) => void;
  readonly log: (message: string) => void;
  readonly now: () => number;
  readonly isStarted: () => boolean;
}

export type DistillIpcHandlers = Required<
  Pick<
    IpcServerHandlers,
    | 'onAssetDecision'
    | 'onAssetAiReview'
    | 'onAssetAiRefine'
    | 'onDistillPolicyUpdate'
    | 'onDistillScanNow'
    | 'onDistillMarkSeen'
    | 'onLegacyAuditAction'
    | 'onDistillDisableAsset'
    | 'onDistillEvolveSkill'
    | 'onDistillPromoteAssetGlobal'
    | 'onDistillDemoteAssetProject'
    | 'onDistillRescueRejected'
    | 'onDismissMigrationNotice'
    | 'onLiveDistillAction'
  >
>;

function sanitizeAssetReviewError(error: unknown): string {
  const raw = collapse(errorMessage(error));
  if (raw.length === 0) {
    return 'AI 复核失败（未知错误）';
  }
  const redacted = raw
    .replace(/Bearer\s+[A-Za-z0-9._-]+/giu, 'Bearer [REDACTED]')
    .replace(/sk-[A-Za-z0-9_-]{8,}/gu, 'sk-[REDACTED]');
  return redacted.length > 200 ? `${redacted.slice(0, 199)}…` : redacted;
}

/**
 * 经验资产工作台（Distill Workbench）IPC 处理器工厂：
 * 负责候选决策、AI 复核/精修、存量规则审计、技能演化、全局升级、规则停用及与复盘/策略的联动广播。
 */
export function createDistillIpcHandlers(ctx: DistillIpcHandlersContext): DistillIpcHandlers {
  const inFlightAssetReviews = new Set<string>();

  const resolveAssetReviewContext = (
    candidateId: string,
  ):
    | { readonly ok: true; readonly context: AssetReviewContext }
    | { readonly ok: false; readonly error: string } => {
    const workbench = ctx.getAssetWorkbench();
    if (workbench?.buildReviewContext === undefined) {
      const error = '当前未启用资产工作台';
      ctx.broadcastIpc({
        type: 'asset_ai_review_result',
        candidateId,
        ok: false,
        error,
        ts: ctx.now(),
      });
      return { ok: false, error };
    }
    const context = workbench.buildReviewContext(candidateId);
    if (context === undefined) {
      const error = '未找到对应候选（可能已处理）';
      ctx.broadcastIpc({
        type: 'asset_ai_review_result',
        candidateId,
        ok: false,
        error,
        ts: ctx.now(),
      });
      return { ok: false, error };
    }
    return { ok: true, context };
  };

  const executeAssetReviewerCall = async (
    candidateId: string,
    traceEvent: 'asset_ai_review' | 'asset_ai_refine',
    invoke: (reviewer: AssetReviewerPort) => Promise<AssetAiReview>,
    extraTrace?: Readonly<Record<string, unknown>>,
  ): Promise<{ readonly ok: boolean; readonly review?: AssetAiReview; readonly error?: string }> => {
    const reviewer = ctx.getActiveAssetReviewer();
    if (reviewer === undefined) {
      const error = '当前未配置可用 AI 模型，请前往设置「工具与运行 → 外部模型」完成配置后重试';
      ctx.broadcastIpc({
        type: 'asset_ai_review_result',
        candidateId,
        ok: false,
        error,
        ts: ctx.now(),
      });
      return { ok: false, error };
    }

    if (inFlightAssetReviews.has(candidateId)) {
      return { ok: false, error: '该条目正在 AI 复核中，请稍候' };
    }

    inFlightAssetReviews.add(candidateId);
    try {
      const review = await invoke(reviewer);
      ctx.getAssetWorkbench()?.saveAiReview?.(candidateId, review);
      ctx.refreshAssetWorkbenchSnapshotCache();
      const ts = ctx.now();
      ctx.broadcastIpc({
        type: 'asset_ai_review_result',
        candidateId,
        ok: true,
        review,
        ts,
      });
      ctx.broadcastAssetCandidatesUpdate();
      ctx.trace(traceEvent, {
        candidateId,
        modelId: review.modelId,
        verdict: review.verdict,
        ...(extraTrace ?? {}),
        ok: true,
      });
      return { ok: true, review };
    } catch (error) {
      const sanitized = sanitizeAssetReviewError(error);
      ctx.log(`${traceEvent} failed (${candidateId}): ${sanitized}`);
      ctx.trace(traceEvent, {
        candidateId,
        ...(extraTrace ?? {}),
        ok: false,
        error: sanitized,
      });
      ctx.broadcastIpc({
        type: 'asset_ai_review_result',
        candidateId,
        ok: false,
        error: sanitized,
        ts: ctx.now(),
      });
      return { ok: false, error: sanitized };
    } finally {
      inFlightAssetReviews.delete(candidateId);
      ctx.broadcastLlmUsageAuditUpdate();
    }
  };

  const handleAssetDecision = (decision: AssetDecisionRequest): AssetDecisionResult => {
    const workbench = ctx.getAssetWorkbench();
    if (workbench === undefined) {
      return {
        candidateId: decision.candidateId,
        action: decision.action,
        ok: false,
        message: '资产工作台未配置',
      };
    }
    const decidedCandidate = ctx
      .getAssetCandidatesCache()
      .find((item) => item.id === decision.candidateId);
    let result: AssetDecisionResult;
    try {
      result = workbench.applyDecision(decision);
    } catch (error) {
      result = {
        candidateId: decision.candidateId,
        action: decision.action,
        ok: false,
        message: errorMessage(error),
      };
    }
    if (result.ok) {
      ctx.refreshAssetWorkbenchSnapshotIncremental({
        removedCandidateId: decision.candidateId,
        pruneCoveredSkills:
          decision.action === 'promote' && decidedCandidate?.exportKind === 'l2_skill',
        refreshObservability: decision.action === 'promote',
      });
    } else {
      ctx.refreshAssetWorkbenchSnapshotCache();
    }
    ctx.trace('asset_decision', {
      candidateId: decision.candidateId,
      action: decision.action,
      ok: result.ok,
      ...(result.targetPath === undefined ? {} : { targetPath: result.targetPath }),
      message: result.message,
    });
    if (result.ok) {
      void ctx.refreshManagedArtifacts().catch((error: unknown) => {
        ctx.log(`refreshManagedArtifacts after assetDecision failed: ${errorMessage(error)}`);
      });
      if (decision.action === 'promote') {
        if (decidedCandidate?.exportKind === 'l3_hook') {
          try {
            ctx.recomputeAllWorkspacePolicies();
          } catch (error) {
            ctx.log(`recomputeAllWorkspacePolicies after promote failed: ${errorMessage(error)}`);
          }
          try {
            ctx.broadcastIpc({
              type: 'approval_audit_update',
              audit: ctx.buildApprovalAuditSnapshot(),
              ...(result.message ? { lastRuleNotice: result.message } : {}),
              ts: ctx.now(),
            });
          } catch (error) {
            ctx.log(`approval_audit_update after promote failed: ${errorMessage(error)}`);
          }
        }
        ctx.invalidateContextAblationCache?.();
        ctx.scheduleContextAblationRefresh?.();
        try {
          ctx.broadcastProjectRetrospectiveSnapshot();
        } catch (error) {
          ctx.log(`retrospective broadcast after promote failed: ${errorMessage(error)}`);
        }
      }
    }
    return result;
  };

  const handleAssetAiReview = async (req: {
    readonly candidateId: string;
    readonly force?: boolean;
  }): Promise<{ readonly ok: boolean; readonly review?: AssetAiReview; readonly error?: string }> => {
    const resolved = resolveAssetReviewContext(req.candidateId);
    if (!resolved.ok) {
      return resolved;
    }
    const { context } = resolved;

    const cachedReview = context.candidate.aiReview;
    if (
      req.force !== true &&
      cachedReview !== undefined &&
      cachedReview.sourceDigest === context.sourceDigest
    ) {
      ctx.broadcastIpc({
        type: 'asset_ai_review_result',
        candidateId: req.candidateId,
        ok: true,
        review: cachedReview,
        ts: ctx.now(),
      });
      return { ok: true, review: cachedReview };
    }

    return executeAssetReviewerCall(
      req.candidateId,
      'asset_ai_review',
      (reviewer) => reviewer.reviewCandidate({ context }),
      { force: req.force === true },
    );
  };

  const handleAssetAiRefine = async (req: {
    readonly candidateId: string;
    readonly instruction: string;
    readonly currentTitle?: string;
    readonly currentDraft?: string;
    readonly currentExportKind?: AssetExportKind;
  }): Promise<{ readonly ok: boolean; readonly review?: AssetAiReview; readonly error?: string }> => {
    const resolved = resolveAssetReviewContext(req.candidateId);
    if (!resolved.ok) {
      return resolved;
    }
    const { context } = resolved;

    return executeAssetReviewerCall(req.candidateId, 'asset_ai_refine', (reviewer) =>
      reviewer.refineCandidate({
        context,
        instruction: req.instruction,
        ...(req.currentTitle === undefined ? {} : { currentTitle: req.currentTitle }),
        ...(req.currentDraft === undefined ? {} : { currentDraft: req.currentDraft }),
        ...(req.currentExportKind === undefined
          ? {}
          : { currentExportKind: req.currentExportKind }),
        ...(context.candidate.aiReview === undefined
          ? {}
          : { previousReview: context.candidate.aiReview }),
      }),
    );
  };

  const broadcastAssetMutationFollowups = (noticeMessage: string, tag: string): void => {
    void ctx.refreshManagedArtifacts().catch((error: unknown) => {
      ctx.log(`refreshManagedArtifacts after ${tag} failed: ${errorMessage(error)}`);
    });
    ctx.broadcastIpc({
      type: 'approval_audit_update',
      audit: ctx.buildApprovalAuditSnapshot(),
      lastRuleNotice: noticeMessage,
      ts: ctx.now(),
    });
  };

  return {
    onAssetDecision: handleAssetDecision,
    onAssetAiReview: handleAssetAiReview,
    onAssetAiRefine: handleAssetAiRefine,

    onDistillPolicyUpdate: (patch) => {
      ctx.getAssetWorkbench()?.updateDistillPolicy?.(patch);
      ctx.refreshAssetCandidates();
      return ctx.getAssetWorkbenchSnapshotCache();
    },

    onDistillScanNow: async (req) => {
      if (ctx.onBeforeDistillScan !== undefined) {
        try {
          await ctx.onBeforeDistillScan();
        } catch (error) {
          ctx.log(`onBeforeDistillScan failed: ${errorMessage(error)}`);
        }
      }
      ctx.refreshAssetCandidates();
      if (req.includeSemanticJudge !== true) {
        const snapshot = ctx.getAssetWorkbenchSnapshotCache();
        return {
          ok: true,
          message: '本地规则已刷新',
          ...(snapshot === undefined ? {} : { snapshot }),
        };
      }
      const judgeResult = await ctx.executeSemanticJudgePass({
        force: true,
        manual: true,
        maxItems: 20,
      });
      let message: string;
      if (!ctx.hasActiveSemanticJudge()) {
        message = '尚未启用外部模型，仅完成本地规则刷新';
      } else if (judgeResult.pendingCount === 0) {
        message = '近 14 天对话已全部提炼完，暂无新规则';
      } else if (judgeResult.judgedCount > 0 && judgeResult.remainingPendingCount > 0) {
        message = `已分析 ${judgeResult.judgedCount} 条新纠偏，新提炼 ${judgeResult.newCandidateCount} 条规则（还有 ${judgeResult.remainingPendingCount} 条可继续）`;
      } else if (judgeResult.judgedCount > 0) {
        message = `已完成：分析 ${judgeResult.judgedCount} 条新纠偏，新提炼 ${judgeResult.newCandidateCount} 条规则`;
      } else {
        message = `AI 提炼未完成（${judgeResult.pendingCount} 条待分析），请检查模型配置或稍后重试`;
      }
      return {
        ok: true,
        message,
        ...(judgeResult.snapshot === undefined ? {} : { snapshot: judgeResult.snapshot }),
      };
    },

    onDistillMarkSeen: (req) => {
      const wb = ctx.getAssetWorkbench() as
        | (AssetWorkbenchPort & {
            markCandidatesSeen?(candidateIds?: readonly string[]): void;
          })
        | undefined;
      wb?.markCandidatesSeen?.(req.candidateIds);
      ctx.refreshAssetCandidates();
      return ctx.getAssetWorkbenchSnapshotCache();
    },

    onLegacyAuditAction: (req) => {
      const wb = ctx.getAssetWorkbench() as
        | (AssetWorkbenchPort & {
            handleLegacyAuditAction?(input: {
              readonly assetId: string;
              readonly code: LegacyAssetAuditCode;
              readonly action: 'keep' | 'narrow';
              readonly narrowPattern?: string;
            }): { readonly ok: boolean; readonly message: string };
          })
        | undefined;
      const res = wb?.handleLegacyAuditAction?.(req) ?? {
        ok: false,
        message: '资产工作台未配置或不支持存量规则审计操作',
      };
      ctx.refreshAssetCandidates();
      if (res.ok && req.action === 'narrow') {
        broadcastAssetMutationFollowups(res.message, 'legacyAuditAction');
      }
      const snapshot = ctx.getAssetWorkbenchSnapshotCache();
      return {
        ...res,
        ...(snapshot === undefined ? {} : { snapshot }),
      };
    },

    onDistillDisableAsset: (req) => {
      const res = ctx.getAssetWorkbench()?.disableActiveAsset?.(req.assetId) ?? {
        ok: false,
        message: '资产工作台未配置或不支持停用规则',
      };
      if (res.ok) {
        ctx.refreshAssetWorkbenchSnapshotIncremental({
          refreshObservability: true,
          restoredAssetId: req.assetId,
        });
        if (!ctx.getAssetCandidatesCache().some((c) => c.id === req.assetId)) {
          ctx.refreshAssetWorkbenchSnapshotCache();
        }
        ctx.broadcastAssetCandidatesUpdate();
        if (!ctx.getAssetCandidatesCache().some((c) => c.id === req.assetId)) {
          const timer = setTimeout(() => {
            if (ctx.isStarted()) {
              ctx.refreshAssetCandidates();
            }
          }, 60);
          timer.unref?.();
        }
        broadcastAssetMutationFollowups(res.message, 'distillDisableAsset');
        ctx.invalidateContextAblationCache?.();
        ctx.scheduleContextAblationRefresh?.();
        ctx.recomputeAllWorkspacePolicies();
        if (ctx.markAssetDisabledInRetrospectiveReports(req.assetId)) {
          ctx.broadcastProjectRetrospectiveSnapshot();
        }
      } else {
        ctx.refreshAssetCandidates();
      }
      const snapshot = ctx.getAssetWorkbenchSnapshotCache();
      return {
        ...res,
        ...(snapshot === undefined ? {} : { snapshot }),
      };
    },

    onDistillEvolveSkill: (req) => {
      if ((req.action as string) === 'downgrade_l1_rule') {
        return {
          ok: false,
          message: '已下线不可逆的技能降级操作，请直接停用技能或在项目深度复盘中管理规矩',
        };
      }
      const wb = ctx.getAssetWorkbench() as
        | (AssetWorkbenchPort & {
            evolveSkillAsset?(
              assetId: string,
              action: 'escalate_l3_gate' | 'revoke_l3_gate',
            ): { readonly ok: boolean; readonly message: string; readonly newAssetId?: string };
          })
        | undefined;
      const res = wb?.evolveSkillAsset?.(req.assetId, req.action) ?? {
        ok: false,
        message: '资产工作台未配置或不支持技能演化操作',
      };
      if (res.ok) {
        ctx.refreshAssetWorkbenchSnapshotIncremental({ refreshObservability: true });
        ctx.broadcastAssetCandidatesUpdate();
        broadcastAssetMutationFollowups(res.message, 'distillEvolveSkill');
        ctx.recomputeAllWorkspacePolicies();
      } else {
        ctx.refreshAssetCandidates();
      }
      const snapshot = ctx.getAssetWorkbenchSnapshotCache();
      return {
        ...res,
        ...(snapshot === undefined ? {} : { snapshot }),
      };
    },

    onDistillPromoteAssetGlobal: (req) => {
      const res = ctx.getAssetWorkbench()?.promoteActiveAssetToGlobal?.(req.assetId) ?? {
        ok: false,
        message: '资产工作台未配置或不支持升级为全局规则',
      };
      if (res.ok) {
        ctx.refreshAssetWorkbenchSnapshotIncremental({ refreshObservability: true });
        ctx.broadcastAssetCandidatesUpdate();
        broadcastAssetMutationFollowups(res.message, 'distillPromoteAssetGlobal');
        ctx.recomputeAllWorkspacePolicies();
      } else {
        ctx.refreshAssetCandidates();
      }
      const snapshot = ctx.getAssetWorkbenchSnapshotCache();
      return {
        ...res,
        ...(snapshot === undefined ? {} : { snapshot }),
      };
    },

    onDistillDemoteAssetProject: (req) => {
      const res = ctx.getAssetWorkbench()?.demoteActiveAssetToProject?.(req.assetId) ?? {
        ok: false,
        message: '资产工作台未配置或不支持退回原项目',
      };
      if (res.ok) {
        ctx.refreshAssetWorkbenchSnapshotIncremental({ refreshObservability: true });
        ctx.broadcastAssetCandidatesUpdate();
        broadcastAssetMutationFollowups(res.message, 'distillDemoteAssetProject');
        ctx.recomputeAllWorkspacePolicies();
      } else {
        ctx.refreshAssetCandidates();
      }
      const snapshot = ctx.getAssetWorkbenchSnapshotCache();
      return {
        ...res,
        ...(snapshot === undefined ? {} : { snapshot }),
      };
    },

    onDistillRescueRejected: (fingerprint) => {
      const ok = ctx.getAssetWorkbench()?.rescueRejectedCandidate?.(fingerprint) ?? false;
      ctx.refreshAssetCandidates();
      const snapshot = ctx.getAssetWorkbenchSnapshotCache();
      return {
        ok,
        message: ok ? '已捞回至待审候选池' : '未找到对应筛除记录',
        ...(snapshot === undefined ? {} : { snapshot }),
      };
    },

    onDismissMigrationNotice: () => {
      ctx.getAssetWorkbench()?.dismissMigrationNotice?.();
      ctx.refreshAssetCandidates();
      return ctx.getAssetWorkbenchSnapshotCache();
    },

    onLiveDistillAction: (req) => {
      const result =
        ctx.getAssetWorkbench()?.handleLiveDistillAction?.(req) ?? {
          candidateId: req.promptId,
          action: req.action,
          ok: false,
          message: '资产工作台未配置',
        };
      ctx.refreshAssetCandidates();
      if (result.ok && req.action === 'promote') {
        void ctx.refreshManagedArtifacts().catch((error: unknown) => {
          ctx.log(`refreshManagedArtifacts after liveDistillAction failed: ${errorMessage(error)}`);
        });
      }
      return result;
    },
  };
}
