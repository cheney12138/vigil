import type { AssetWorkbenchSyncExtension } from './distill-ipc-handlers.js';
import { syncDisabledAssetsToRetrospectiveReports } from './retrospective-ipc-handlers.js';
import { errorMessage, nonEmpty, projectNameOf } from './session-helpers.js';
import { persistGuardConfigFieldsSync } from '../../adapters/headless-steering/fs-steering-store.js';
import {
  deleteCodeRuleSync,
  deleteCommandGuardRuleSync,
  deleteDeliveryContractRuleSync,
  upsertCodeRuleSync,
  upsertCommandGuardRuleSync,
  upsertDeliveryContractRuleSync,
} from '../../adapters/policy/fs-policy-writer.js';
import { recordLiveCorrectionBestEffort } from '../../adapters/smartflow/correction-recorder.js';
import { recordPolicyHitBestEffort } from '../../adapters/smartflow/policy-hit-recorder.js';
import type { ImmuneRuleModeMap } from '../../domain/types.js';
import type {
  ApprovalAuditSnapshot,
  AssetWorkbenchPort,
  CostAuditSnapshot,
  IpcServerHandlers,
} from '../../ports/index.js';

export interface PolicyIpcHandlersContext {
  readonly homeDir?: string;
  readonly vigilRoot?: string;
  readonly guardConfigPath?: string;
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
  readonly refreshManagedArtifacts?: () => Promise<unknown>;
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
    readonly preventInteractiveHangEnabled?: boolean;
    readonly secretGuardEnabled?: boolean;
    readonly coldCacheAlertEnabled?: boolean;
    readonly cacheKeepaliveEnabled?: boolean;
    readonly cacheKeepaliveMaxPings?: number;
    readonly cacheKeepalivePauseOnBattery?: boolean;
    readonly cacheKeepaliveMinContextTokens?: number;
  }) => void;
  readonly setDangerousCommandGuardEnabled: (enabled: boolean) => void;
  readonly setGitPushAndReleaseGuardEnabled?: (enabled: boolean) => void;
  readonly setTrustedProjects?: (projects: readonly string[]) => void;
  readonly setDangerousCommandExcludeProjects?: (projects: readonly string[]) => void;
  readonly setGitPushAndReleaseExcludeProjects?: (projects: readonly string[]) => void;
  readonly setAgyIslandQuestionReplyEnabled?: (enabled: boolean) => void;
  readonly setSteeringAutonomyMode?: (mode: 'observe' | 'assist' | 'autopilot') => void;
  readonly setImmuneRuleModes?: (
    modes: Partial<ImmuneRuleModeMap> & {
      readonly shadow_code_redline_stop?: 'shadow' | 'soft_block';
    },
  ) => void;
  readonly broadcastImmuneAuditSummary?: () => void;
  readonly upsertCommandGuardRule?: typeof upsertCommandGuardRuleSync;
  readonly deleteCommandGuardRule?: typeof deleteCommandGuardRuleSync;
  readonly upsertCodeRule?: typeof upsertCodeRuleSync;
  readonly deleteCodeRule?: typeof deleteCodeRuleSync;
  readonly upsertDeliveryContractRule?: typeof upsertDeliveryContractRuleSync;
  readonly deleteDeliveryContractRule?: typeof deleteDeliveryContractRuleSync;
  readonly recordLiveCorrection?: typeof recordLiveCorrectionBestEffort;
  readonly recordPolicyHit?: typeof recordPolicyHitBestEffort;
}

export type PolicyIpcHandlers = Required<
  Pick<
    IpcServerHandlers,
    | 'onPolicyRuleUpsert'
    | 'onPolicyRuleDelete'
    | 'onPolicyCodeRuleUpsert'
    | 'onPolicyCodeRuleDelete'
    | 'onPolicyDeliveryContractUpsert'
    | 'onPolicyDeliveryContractDelete'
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
  const upsertCodeRule = ctx.upsertCodeRule ?? upsertCodeRuleSync;
  const deleteCodeRule = ctx.deleteCodeRule ?? deleteCodeRuleSync;
  const upsertDeliveryContract =
    ctx.upsertDeliveryContractRule ?? upsertDeliveryContractRuleSync;
  const deleteDeliveryContract =
    ctx.deleteDeliveryContractRule ?? deleteDeliveryContractRuleSync;
  const recordCorrection = ctx.recordLiveCorrection ?? recordLiveCorrectionBestEffort;
  const recordHit = ctx.recordPolicyHit ?? recordPolicyHitBestEffort;

  const rootOpts = {
    ...(ctx.homeDir === undefined ? {} : { homeDir: ctx.homeDir }),
    ...(ctx.vigilRoot === undefined ? {} : { vigilRoot: ctx.vigilRoot }),
  };

  const syncWorkbenchAfterUpsert = (
    ruleId: string,
    patch: {
      readonly pattern?: string;
      readonly action?: string;
      readonly enabled?: boolean;
    },
  ): void => {
    const syncRes = ctx.getAssetWorkbenchWithSync()?.syncExternalPolicyRuleUpserted?.(
      ruleId,
      patch,
    );
    if (syncRes !== undefined) {
      const reportChanged =
        patch.enabled === false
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
  };

  const syncWorkbenchAfterDelete = (ruleId: string): void => {
    const syncRes = ctx.getAssetWorkbenchWithSync()?.syncExternalPolicyRuleDeleted?.(ruleId);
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
  };

  const refreshPolicyScopeAfterUpsert = (
    scope: 'global' | 'private_project',
    cwd: string | undefined,
  ): void => {
    const targetCwd = nonEmpty(cwd);
    if (scope === 'global' || targetCwd === undefined) {
      ctx.recomputeAllWorkspacePolicies();
    } else {
      ctx.observePolicyForCwd(targetCwd);
    }
  };

  const triggerManagedArtifactsRefresh = (tag: string): void => {
    if (ctx.refreshManagedArtifacts === undefined) {
      return;
    }
    void ctx.refreshManagedArtifacts().catch((error: unknown) => {
      ctx.log(`refreshManagedArtifacts after ${tag} failed: ${errorMessage(error)}`);
    });
  };

  return {
    onPolicyRuleUpsert: (payload) => {
      const result = upsertRule({
        ...payload,
        ...rootOpts,
      });
      if (!result.ok) {
        return { ok: false, error: result.error ?? result.notice };
      }
      ctx.log(`命令策略规则已保存（${result.ruleId}）：${result.filePath}`);
      refreshPolicyScopeAfterUpsert(payload.scope, payload.cwd);
      syncWorkbenchAfterUpsert(result.ruleId, {
        pattern: payload.pattern,
        action: payload.action,
        ...(payload.enabled === undefined ? {} : { enabled: payload.enabled }),
      });
      triggerManagedArtifactsRefresh('policyRuleUpsert');
      return {
        ok: true,
        audit: ctx.buildApprovalAuditSnapshot(),
        notice: result.notice,
      };
    },

    onPolicyRuleDelete: (payload) => {
      const result = deleteRule({
        ...payload,
        ...rootOpts,
      });
      if (!result.ok) {
        return { ok: false, error: result.error ?? result.notice };
      }
      ctx.log(`命令策略规则已删除（${payload.ruleId}）：${result.filePath}`);
      syncWorkbenchAfterDelete(payload.ruleId);
      ctx.recomputeAllWorkspacePolicies();
      triggerManagedArtifactsRefresh('policyRuleDelete');
      return {
        ok: true,
        audit: ctx.buildApprovalAuditSnapshot(),
        notice: result.notice,
      };
    },

    onPolicyCodeRuleUpsert: (payload) => {
      const result = upsertCodeRule({
        ...payload,
        ...rootOpts,
      });
      if (!result.ok) {
        return { ok: false, error: result.error ?? result.notice };
      }
      ctx.log(`代码红线规则已保存（${result.ruleId}）：${result.filePath}`);
      refreshPolicyScopeAfterUpsert(payload.scope, payload.cwd);
      syncWorkbenchAfterUpsert(result.ruleId, {
        ...(payload.forbidPattern === undefined ? {} : { pattern: payload.forbidPattern }),
        action: payload.severity === 'red' ? 'deny' : 'confirm',
        ...(payload.enabled === undefined ? {} : { enabled: payload.enabled }),
      });
      triggerManagedArtifactsRefresh('policyCodeRuleUpsert');
      return {
        ok: true,
        audit: ctx.buildApprovalAuditSnapshot(),
        notice: result.notice,
      };
    },

    onPolicyCodeRuleDelete: (payload) => {
      const result = deleteCodeRule({
        ...payload,
        ...rootOpts,
      });
      if (!result.ok) {
        return { ok: false, error: result.error ?? result.notice };
      }
      ctx.log(`代码红线规则已删除（${payload.ruleId}）：${result.filePath}`);
      syncWorkbenchAfterDelete(payload.ruleId);
      ctx.recomputeAllWorkspacePolicies();
      triggerManagedArtifactsRefresh('policyCodeRuleDelete');
      return {
        ok: true,
        audit: ctx.buildApprovalAuditSnapshot(),
        notice: result.notice,
      };
    },

    onPolicyDeliveryContractUpsert: (payload) => {
      const result = upsertDeliveryContract({
        ...payload,
        ...rootOpts,
      });
      if (!result.ok) {
        return { ok: false, error: result.error ?? result.notice };
      }
      ctx.log(`交付契约已保存（${result.ruleId}）：${result.filePath}`);
      refreshPolicyScopeAfterUpsert(payload.scope, payload.cwd);
      syncWorkbenchAfterUpsert(result.ruleId, {
        ...(payload.enabled === undefined ? {} : { enabled: payload.enabled }),
      });
      triggerManagedArtifactsRefresh('policyDeliveryContractUpsert');
      return {
        ok: true,
        audit: ctx.buildApprovalAuditSnapshot(),
        notice: result.notice,
      };
    },

    onPolicyDeliveryContractDelete: (payload) => {
      const result = deleteDeliveryContract({
        ...payload,
        ...rootOpts,
      });
      if (!result.ok) {
        return { ok: false, error: result.error ?? result.notice };
      }
      ctx.log(`交付契约已删除（${payload.ruleId}）：${result.filePath}`);
      syncWorkbenchAfterDelete(payload.ruleId);
      ctx.recomputeAllWorkspacePolicies();
      triggerManagedArtifactsRefresh('policyDeliveryContractDelete');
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
        extra?.preventInteractiveHangEnabled !== undefined ||
        extra?.secretGuardEnabled !== undefined ||
        extra?.coldCacheAlertEnabled !== undefined ||
        extra?.cacheKeepaliveEnabled !== undefined ||
        extra?.cacheKeepaliveMaxPings !== undefined ||
        extra?.cacheKeepalivePauseOnBattery !== undefined ||
        extra?.cacheKeepaliveMinContextTokens !== undefined
      ) {
        ctx.setEfficiencyGuardConfig({
          ...(extra.preventRepeatLargeReadEnabled === undefined
            ? {}
            : { preventRepeatLargeReadEnabled: extra.preventRepeatLargeReadEnabled }),
          ...(extra.preventRunawayCommandEnabled === undefined
            ? {}
            : { preventRunawayCommandEnabled: extra.preventRunawayCommandEnabled }),
          ...(extra.preventInteractiveHangEnabled === undefined
            ? {}
            : { preventInteractiveHangEnabled: extra.preventInteractiveHangEnabled }),
          ...(extra.secretGuardEnabled === undefined
            ? {}
            : { secretGuardEnabled: extra.secretGuardEnabled }),
          ...(extra.coldCacheAlertEnabled === undefined
            ? {}
            : { coldCacheAlertEnabled: extra.coldCacheAlertEnabled }),
          ...(extra.cacheKeepaliveEnabled === undefined
            ? {}
            : { cacheKeepaliveEnabled: extra.cacheKeepaliveEnabled }),
          ...(extra.cacheKeepaliveMaxPings === undefined
            ? {}
            : { cacheKeepaliveMaxPings: extra.cacheKeepaliveMaxPings }),
          ...(extra.cacheKeepalivePauseOnBattery === undefined
            ? {}
            : { cacheKeepalivePauseOnBattery: extra.cacheKeepalivePauseOnBattery }),
          ...(extra.cacheKeepaliveMinContextTokens === undefined
            ? {}
            : { cacheKeepaliveMinContextTokens: extra.cacheKeepaliveMinContextTokens }),
        });
      }
      if (extra?.agyIslandQuestionReplyEnabled !== undefined) {
        ctx.setAgyIslandQuestionReplyEnabled?.(extra.agyIslandQuestionReplyEnabled);
      }
      if (extra?.trustedProjects !== undefined) {
        if (ctx.setTrustedProjects !== undefined) {
          ctx.setTrustedProjects(extra.trustedProjects);
        } else {
          const hasIsolatedGuardTarget =
            nonEmpty(ctx.homeDir) !== undefined || nonEmpty(ctx.guardConfigPath) !== undefined;
          if (
            hasIsolatedGuardTarget ||
            (process.env['VITEST'] !== 'true' && process.env['NODE_ENV'] !== 'test')
          ) {
            persistGuardConfigFieldsSync(
              { trustedProjects: extra.trustedProjects },
              ctx.homeDir,
              ctx.guardConfigPath,
            );
          }
        }
      }
      if (extra?.dangerousCommandExcludeProjects !== undefined) {
        if (ctx.setDangerousCommandExcludeProjects !== undefined) {
          ctx.setDangerousCommandExcludeProjects(extra.dangerousCommandExcludeProjects);
        } else {
          const hasIsolatedGuardTarget =
            nonEmpty(ctx.homeDir) !== undefined || nonEmpty(ctx.guardConfigPath) !== undefined;
          if (
            hasIsolatedGuardTarget ||
            (process.env['VITEST'] !== 'true' && process.env['NODE_ENV'] !== 'test')
          ) {
            persistGuardConfigFieldsSync(
              { dangerousCommandExcludeProjects: extra.dangerousCommandExcludeProjects },
              ctx.homeDir,
              ctx.guardConfigPath,
            );
          }
        }
      }
      if (extra?.gitPushAndReleaseGuardEnabled !== undefined) {
        if (ctx.setGitPushAndReleaseGuardEnabled !== undefined) {
          ctx.setGitPushAndReleaseGuardEnabled(extra.gitPushAndReleaseGuardEnabled);
        } else {
          const hasIsolatedGuardTarget =
            nonEmpty(ctx.homeDir) !== undefined || nonEmpty(ctx.guardConfigPath) !== undefined;
          if (
            hasIsolatedGuardTarget ||
            (process.env['VITEST'] !== 'true' && process.env['NODE_ENV'] !== 'test')
          ) {
            persistGuardConfigFieldsSync(
              { gitPushAndReleaseGuardEnabled: extra.gitPushAndReleaseGuardEnabled },
              ctx.homeDir,
              ctx.guardConfigPath,
            );
          }
        }
      }
      if (extra?.gitPushAndReleaseExcludeProjects !== undefined) {
        if (ctx.setGitPushAndReleaseExcludeProjects !== undefined) {
          ctx.setGitPushAndReleaseExcludeProjects(extra.gitPushAndReleaseExcludeProjects);
        } else {
          const hasIsolatedGuardTarget =
            nonEmpty(ctx.homeDir) !== undefined || nonEmpty(ctx.guardConfigPath) !== undefined;
          if (
            hasIsolatedGuardTarget ||
            (process.env['VITEST'] !== 'true' && process.env['NODE_ENV'] !== 'test')
          ) {
            persistGuardConfigFieldsSync(
              { gitPushAndReleaseExcludeProjects: extra.gitPushAndReleaseExcludeProjects },
              ctx.homeDir,
              ctx.guardConfigPath,
            );
          }
        }
      }
      if (extra?.steeringAutonomyMode !== undefined) {
        if (ctx.setSteeringAutonomyMode !== undefined) {
          ctx.setSteeringAutonomyMode(extra.steeringAutonomyMode);
        } else {
          const hasIsolatedGuardTarget =
            nonEmpty(ctx.homeDir) !== undefined || nonEmpty(ctx.guardConfigPath) !== undefined;
          if (
            hasIsolatedGuardTarget ||
            (process.env['VITEST'] !== 'true' && process.env['NODE_ENV'] !== 'test')
          ) {
            persistGuardConfigFieldsSync(
              { steeringAutonomyMode: extra.steeringAutonomyMode },
              ctx.homeDir,
              ctx.guardConfigPath,
            );
          }
          ctx.broadcastImmuneAuditSummary?.();
        }
      }
      if (extra?.immuneRuleModes !== undefined) {
        if (ctx.setImmuneRuleModes !== undefined) {
          ctx.setImmuneRuleModes(extra.immuneRuleModes);
        } else {
          const hasIsolatedGuardTarget =
            nonEmpty(ctx.homeDir) !== undefined || nonEmpty(ctx.guardConfigPath) !== undefined;
          if (
            hasIsolatedGuardTarget ||
            (process.env['VITEST'] !== 'true' && process.env['NODE_ENV'] !== 'test')
          ) {
            persistGuardConfigFieldsSync(
              { immuneRuleModes: extra.immuneRuleModes },
              ctx.homeDir,
              ctx.guardConfigPath,
            );
          }
          ctx.broadcastImmuneAuditSummary?.();
        }
      }
    },

    onDangerousCommandGuardConfig: (enabled) => {
      ctx.setDangerousCommandGuardEnabled(enabled);
    },
  };
}
