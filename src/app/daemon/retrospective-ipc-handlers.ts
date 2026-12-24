import type { AssetWorkbenchSyncExtension } from './distill-ipc-handlers.js';
import { errorMessage } from './session-helpers.js';
import type {
  ProjectRetrospectiveService,
  SnapshotChangeMeta,
} from '../../adapters/smartflow/project-retrospective-service.js';
import type { ProjectRetrospectiveSnapshot } from '../../domain/distillation/retrospective-types.js';
import type {
  ApprovalAuditSnapshot,
  AssetWorkbenchPort,
  IpcServerHandlers,
  IpcServerMessage,
  IpcServerPort,
} from '../../ports/index.js';

export type ProjectRetrospectiveHandle = Pick<
  ProjectRetrospectiveService,
  'getSnapshot' | 'runRetrospective' | 'decideItem' | 'markAssetDisabledInReports'
>;

export interface RetrospectiveIpcHandlersContext {
  readonly getProjectRetrospective: () => ProjectRetrospectiveHandle | undefined;
  readonly onBeforeDistillScan?: () => Promise<void> | void;
  readonly broadcastLlmUsageAuditUpdate: () => void;
  readonly refreshAssetWorkbenchSnapshotIncremental: (mutation?: {
    readonly removedCandidateId?: string;
    readonly restoredAssetId?: string;
    readonly pruneCoveredSkills?: boolean;
    readonly refreshObservability?: boolean;
  }) => void;
  readonly broadcastAssetCandidatesUpdate: () => void;
  readonly recomputeAllWorkspacePolicies: () => void;
  readonly refreshManagedArtifacts: () => Promise<unknown>;
  readonly buildApprovalAuditSnapshot?: () => ApprovalAuditSnapshot;
  readonly broadcastIpc?: (message: IpcServerMessage) => void;
  readonly invalidateContextAblationCache?: () => void;
  readonly scheduleContextAblationRefresh?: () => void;
  readonly now?: () => number;
  readonly getAssetWorkbenchWithSync: () =>
    | (AssetWorkbenchPort & AssetWorkbenchSyncExtension)
    | undefined;
  readonly log: (message: string) => void;
}

export type RetrospectiveIpcHandlers = Required<
  Pick<
    IpcServerHandlers,
    | 'getProjectRetrospective'
    | 'onRetrospectiveList'
    | 'onRetrospectiveRun'
    | 'onRetrospectiveDecideItem'
  >
>;

/**
 * 将停用/删除的资产 ID 同步标记到所有项目深度复盘报告中。
 */
export function syncDisabledAssetsToRetrospectiveReports(
  projectRetrospective: Pick<ProjectRetrospectiveHandle, 'markAssetDisabledInReports'> | undefined,
  assetIds: readonly string[],
): boolean {
  if (assetIds.length === 0 || projectRetrospective === undefined) {
    return false;
  }
  let reportChanged = false;
  for (const assetId of assetIds) {
    if (projectRetrospective.markAssetDisabledInReports(assetId)) {
      reportChanged = true;
    }
  }
  return reportChanged;
}

/**
 * 向全部已连接 IPC 客户端广播最新的项目深度复盘快照。
 */
export function broadcastProjectRetrospectiveSnapshot(params: {
  readonly ipc: Pick<IpcServerPort, 'broadcast'>;
  readonly now: () => number;
  readonly projectRetrospective: Pick<ProjectRetrospectiveHandle, 'getSnapshot'> | undefined;
  readonly snapshot?: ProjectRetrospectiveSnapshot;
  readonly meta?: SnapshotChangeMeta;
}): void {
  const resolved = params.snapshot ?? params.projectRetrospective?.getSnapshot();
  if (resolved === undefined) {
    return;
  }
  params.ipc.broadcast({
    type: 'retrospective_snapshot',
    snapshot: resolved,
    ...(params.meta?.lastActionMessage ? { lastActionMessage: params.meta.lastActionMessage } : {}),
    ...(params.meta?.lastActionOk !== undefined ? { lastActionOk: params.meta.lastActionOk } : {}),
    ...(params.meta?.lastAdoptedAssetId
      ? { lastAdoptedAssetId: params.meta.lastAdoptedAssetId }
      : {}),
    ts: params.now(),
  });
}

/**
 * 项目深度复盘（Retrospective）IPC 处理器工厂：
 * 负责列表查询、手动触发复盘、建议采纳（联动资产工作台/策略/托管文件）与忽略（记录负样本）。
 */
export function createRetrospectiveIpcHandlers(
  ctx: RetrospectiveIpcHandlersContext,
): RetrospectiveIpcHandlers {
  return {
    getProjectRetrospective: () => ctx.getProjectRetrospective()?.getSnapshot(),

    onRetrospectiveList: () => {
      const retrospective = ctx.getProjectRetrospective();
      if (retrospective === undefined) {
        throw new Error('项目深度复盘服务未启用');
      }
      return retrospective.getSnapshot();
    },

    onRetrospectiveRun: async (req) => {
      const retrospective = ctx.getProjectRetrospective();
      if (retrospective === undefined) {
        throw new Error('项目深度复盘服务未启用');
      }
      const beforeExtract = ctx.onBeforeDistillScan;
      try {
        return await retrospective.runRetrospective(req.projectKey, {
          ...(req.force === undefined ? {} : { force: req.force }),
          ...(beforeExtract === undefined
            ? {}
            : {
                beforeExtract: async () => {
                  await beforeExtract();
                },
              }),
        });
      } finally {
        ctx.broadcastLlmUsageAuditUpdate();
      }
    },

    onRetrospectiveDecideItem: (req) => {
      const retrospective = ctx.getProjectRetrospective();
      if (retrospective === undefined) {
        throw new Error('项目深度复盘服务未启用');
      }
      const beforeSnap = retrospective.getSnapshot();
      const beforeItem = beforeSnap.reportsByProjectKey[req.projectKey]?.items.find(
        (item) => item.itemId === req.itemId,
      );
      const res = retrospective.decideItem(req);
      if (res.ok && req.action === 'adopt') {
        ctx.refreshAssetWorkbenchSnapshotIncremental({ refreshObservability: true });
        ctx.broadcastAssetCandidatesUpdate();
        ctx.recomputeAllWorkspacePolicies();
        void ctx.refreshManagedArtifacts().catch((error: unknown) => {
          ctx.log(
            `refreshManagedArtifacts after retrospectiveDecideItem failed: ${errorMessage(error)}`,
          );
        });
        if (ctx.buildApprovalAuditSnapshot !== undefined && ctx.broadcastIpc !== undefined) {
          try {
            ctx.broadcastIpc({
              type: 'approval_audit_update',
              audit: ctx.buildApprovalAuditSnapshot(),
              ...(res.message ? { lastRuleNotice: res.message } : {}),
              ts: ctx.now?.() ?? Date.now(),
            });
          } catch (error) {
            ctx.log(
              `approval_audit_update after retrospective adopt failed: ${errorMessage(error)}`,
            );
          }
        }
        ctx.invalidateContextAblationCache?.();
        ctx.scheduleContextAblationRefresh?.();
      } else if (res.ok && req.action === 'dismiss') {
        const targetItem =
          res.snapshot?.reportsByProjectKey?.[req.projectKey]?.items.find(
            (item) => item.itemId === req.itemId,
          ) ?? beforeItem;
        if (targetItem !== undefined) {
          ctx.getAssetWorkbenchWithSync()?.recordRetrospectiveDismissalNegativeSample?.({
            projectKey: req.projectKey,
            title: targetItem.title,
            category: targetItem.category,
            ...(targetItem.guardPattern === undefined
              ? {}
              : { pattern: targetItem.guardPattern }),
          });
        }
        ctx.recomputeAllWorkspacePolicies();
        if (ctx.buildApprovalAuditSnapshot !== undefined && ctx.broadcastIpc !== undefined) {
          try {
            ctx.broadcastIpc({
              type: 'approval_audit_update',
              audit: ctx.buildApprovalAuditSnapshot(),
              ...(res.message ? { lastRuleNotice: res.message } : {}),
              ts: ctx.now?.() ?? Date.now(),
            });
          } catch (error) {
            ctx.log(
              `approval_audit_update after retrospective dismiss failed: ${errorMessage(error)}`,
            );
          }
        }
        ctx.invalidateContextAblationCache?.();
        ctx.scheduleContextAblationRefresh?.();
      }
      return res;
    },
  };
}
