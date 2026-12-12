import type { AssetWorkbenchSyncExtension } from './distill-ipc-handlers.js';
import { syncDisabledAssetsToRetrospectiveReports } from './retrospective-ipc-handlers.js';
import { nonEmpty } from './session-helpers.js';
import {
  deleteCommandGuardRuleSync,
  upsertCommandGuardRuleSync,
} from '../../adapters/policy/fs-policy-writer.js';
import { recordLiveCorrectionBestEffort } from '../../adapters/smartflow/correction-recorder.js';
import { recordPolicyHitBestEffort } from '../../adapters/smartflow/policy-hit-recorder.js';
import { projectNameOf } from './session-helpers.js';
import type {
  ApprovalAuditSnapshot,
  AssetWorkbenchPort,
  CostAuditSnapshot,
  IpcServerHandlers,
} from '../../ports/index.js';

export interface PolicyIpcHandlersContext {
  readonly homeDir?: string;
  readonly vigilRoot?: string;
  readonly resolveSmartFlowTraceDbPath: () => string | undefined;
  readonly log: (message: string) => void;
  readonly observePolicyForCwd: (cwd: string) => void;
  readonly getAssetWorkbenchWithSync: () =>
    | (AssetWorkbenchPort & AssetWorkbenchSyncExtension)
    | undefined;
  readonly getProjectRetrospective: () =>
    | { markAssetDisabledInReports(assetId: string): boolean }
    | undefined;
  readonly refreshAssetWorkbenchSnapshotIncremental: (mutation?: {
    readonly removedCandidateId?: string;
    readonly restoredAssetId?: string;
    readonly pruneCoveredSkills?: boolean;
    readonly refreshObservability?: boolean;
  }) => void;
  readonly broadcastAssetCandidatesUpdate: () => void;
  readonly broadcastProjectRetrospectiveSnapshot: () => void;
  readonly recomputeAllWorkspacePolicies: () => void;
  readonly buildApprovalAuditSnapshot: () => ApprovalAuditSnapshot;
  readonly getCostAuditSnapshot?: () => CostAuditSnapshot | undefined;
  readonly refreshCostAudit?: (days: number, sync: boolean) => Promise<void> | void;
  readonly scheduleAsyncAssetCandidatesRefresh: () => void;
  readonly scheduleDebouncedLiveSemanticJudge: () => void;
  readonly setRuntimeGuardrailHintsEnabled: (enabled: boolean) => void;
  readonly setHeadlessGitGuardEnabled: (enabled: boolean) => void;
  readonly setEfficiencyGuardConfig: (patch: {
    readonly preventRepeatLargeReadEnabled?: boolean;
    readonly preventRunawayCommandEnabled?: boolean;
    readonly coldCacheAlertEnabled?: boolean;
  }) => void;
  readonly setDangerousCommandGuardEnabled: (enabled: boolean) => void;
  readonly upsertCommandGuardRule?: typeof upsertCommandGuardRuleSync;
  readonly deleteCommandGuardRule?: typeof deleteCommandGuardRuleSync;
  readonly recordLiveCorrection?: typeof recordLiveCorrectionBestEffort;
  readonly recordPolicyHit?: typeof recordPolicyHitBestEffort;
}

export type PolicyIpcHandlers = Required<
  Pick<
    IpcServerHandlers,
    | 'onPolicyRuleUpsert'
    | 'onPolicyRuleDelete'
    | 'onRecordLiveCorrection'
    | 'onRuntimeGuardrailConfig'
    | 'onDangerousCommandGuardConfig'
  >
>;

/**
 * 策略与运行时护栏 IPC 处理器工厂：
 * 负责命令规则增删改（含 Phase 2 资产工作台与复盘报告双向联动）、实时纠偏埋点与各类护栏开关。
 */
export function createPolicyIpcHandlers(ctx: PolicyIpcHandlersContext): PolicyIpcHandlers {
  const upsertRule = ctx.upsertCommandGuardRule ?? upsertCommandGuardRuleSync;
  const deleteRule = ctx.deleteCommandGuardRule ?? deleteCommandGuardRuleSync;
  const recordCorrection = ctx.recordLiveCorrection ?? recordLiveCorrectionBestEffort;
  const recordHit = ctx.recordPolicyHit ?? recordPolicyHitBestEffort;

  return {
    onPolicyRuleUpsert: (payload) => {
      const result = upsertRule({
        ...payload,
        ...(ctx.homeDir === undefined ? {} : { homeDir: ctx.homeDir }),
        ...(ctx.vigilRoot === undefined ? {} : { vigilRoot: ctx.vigilRoot }),
      });
      if (!result.ok) {
        return { ok: false, error: result.error ?? result.notice };
      }
      ctx.log(`命令策略规则已保存（${result.ruleId}）：${result.filePath}`);
      const targetCwd = nonEmpty(payload.cwd);
      if (targetCwd !== undefined) {
        ctx.observePolicyForCwd(targetCwd);
      }
      const syncRes = ctx.getAssetWorkbenchWithSync()?.syncExternalPolicyRuleUpserted?.(
        result.ruleId,
        {
          pattern: payload.pattern,
          action: payload.action,
          ...(payload.enabled === undefined ? {} : { enabled: payload.enabled }),
        },
      );
      if (syncRes !== undefined) {
        const reportChanged =
          payload.enabled === false
            ? syncDisabledAssetsToRetrospectiveReports(
                ctx.getProjectRetrospective(),
                syncRes.affectedAssetIds,
              )
            : false;
        if (syncRes.snapshotChanged || reportChanged) {
          ctx.refreshAssetWorkbenchSnapshotIncremental({ refreshObservability: true });
          ctx.broadcastAssetCandidatesUpdate();
        }
        if (reportChanged) {
          ctx.broadcastProjectRetrospectiveSnapshot();
        }
      }
      return {
        ok: true,
        audit: ctx.buildApprovalAuditSnapshot(),
        notice: result.notice,
      };
    },

    onPolicyRuleDelete: (payload) => {
      const result = deleteRule({
        ...payload,
        ...(ctx.homeDir === undefined ? {} : { homeDir: ctx.homeDir }),
        ...(ctx.vigilRoot === undefined ? {} : { vigilRoot: ctx.vigilRoot }),
      });
      if (!result.ok) {
        return { ok: false, error: result.error ?? result.notice };
      }
      ctx.log(`命令策略规则已删除（${payload.ruleId}）：${result.filePath}`);
      const syncRes = ctx.getAssetWorkbenchWithSync()?.syncExternalPolicyRuleDeleted?.(
        payload.ruleId,
      );
      if (syncRes !== undefined) {
        const reportChanged = syncDisabledAssetsToRetrospectiveReports(
          ctx.getProjectRetrospective(),
          syncRes.affectedAssetIds,
        );
        if (syncRes.snapshotChanged || syncRes.affectedAssetIds.length > 0) {
          ctx.refreshAssetWorkbenchSnapshotIncremental({ refreshObservability: true });
          ctx.broadcastAssetCandidatesUpdate();
          if (reportChanged || ctx.getProjectRetrospective() !== undefined) {
            ctx.broadcastProjectRetrospectiveSnapshot();
          }
        } else if (reportChanged) {
          ctx.broadcastProjectRetrospectiveSnapshot();
        }
      }
      ctx.recomputeAllWorkspacePolicies();
      return {
        ok: true,
        audit: ctx.buildApprovalAuditSnapshot(),
        notice: result.notice,
      };
    },

    onRecordLiveCorrection: (payload) => {
      const traceDbPath = ctx.resolveSmartFlowTraceDbPath();
      recordCorrection(payload, traceDbPath);
      if (payload.kind === 'cold_cache_handoff') {
        const projectKey =
          nonEmpty(payload.projectName) ??
          (nonEmpty(payload.cwd) !== undefined ? projectNameOf(payload.cwd!) : undefined);
        const detail = nonEmpty(payload.detail);
        recordHit(
          {
            agent: payload.agent,
            ...(projectKey === undefined ? {} : { projectKey }),
            ruleId: 'efficiency_cold_cache_handoff',
            ruleKind: 'efficiency_guard',
            decision: 'allow',
            toolName: 'notch_handoff',
            ...(detail === undefined ? {} : { target: detail }),
          },
          traceDbPath,
        );
        const currentAudit = ctx.getCostAuditSnapshot?.();
        if (currentAudit?.status === 'ready') {
          void ctx.refreshCostAudit?.(currentAudit.days, false);
        }
      }
      ctx.scheduleAsyncAssetCandidatesRefresh();
      if (
        (payload.kind === 'manual_interrupt' || payload.kind === 'copy_steering') &&
        nonEmpty(payload.reason) !== undefined
      ) {
        ctx.scheduleDebouncedLiveSemanticJudge();
      }
    },

    onRuntimeGuardrailConfig: (enabled, extra) => {
      if (extra?.skipRuntimeHintsUpdate !== true) {
        ctx.setRuntimeGuardrailHintsEnabled(enabled);
      }
      if (extra?.headlessGitGuardEnabled !== undefined) {
        ctx.setHeadlessGitGuardEnabled(extra.headlessGitGuardEnabled);
      }
      if (
        extra?.preventRepeatLargeReadEnabled !== undefined ||
        extra?.preventRunawayCommandEnabled !== undefined ||
        extra?.coldCacheAlertEnabled !== undefined
      ) {
        ctx.setEfficiencyGuardConfig({
          ...(extra.preventRepeatLargeReadEnabled === undefined
            ? {}
            : { preventRepeatLargeReadEnabled: extra.preventRepeatLargeReadEnabled }),
          ...(extra.preventRunawayCommandEnabled === undefined
            ? {}
            : { preventRunawayCommandEnabled: extra.preventRunawayCommandEnabled }),
          ...(extra.coldCacheAlertEnabled === undefined
            ? {}
            : { coldCacheAlertEnabled: extra.coldCacheAlertEnabled }),
        });
      }
    },

    onDangerousCommandGuardConfig: (enabled) => {
      ctx.setDangerousCommandGuardEnabled(enabled);
    },
  };
}
