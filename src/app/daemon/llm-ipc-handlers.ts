import { errorMessage } from './session-helpers.js';
import type {
  IpcServerHandlers,
  IpcServerPort,
  LlmConfigSaveRequest,
  LlmConfigSaveResult,
  LlmConfigSnapshot,
  LlmConfigTestRequest,
  LlmConnectivityTestResult,
  LlmUsageAuditSnapshot,
  LlmUsageSummary,
  LlmUsageWindowStats,
  UsageLedgerPort,
} from '../../ports/index.js';

export const DEFAULT_DAILY_AUTO_DIAGNOSE_LIMIT = 40;

export function buildEmptyLlmUsageWindowStats(summary?: LlmUsageSummary): LlmUsageWindowStats {
  return {
    remoteCalls: summary?.remoteCalls ?? 0,
    localCacheHits: summary?.localCacheHits ?? 0,
    degradedCalls: summary?.degradedCalls ?? 0,
    promptTokens: summary?.promptTokens ?? 0,
    completionTokens: summary?.completionTokens ?? 0,
    totalTokens: summary?.totalTokens ?? 0,
    promptCacheHitTokens: summary?.promptCacheHitTokens ?? 0,
    avgLatencyMs: summary?.avgLatencyMs ?? 0,
    ...(summary?.lastCallAt === undefined ? {} : { lastCallAt: summary.lastCallAt }),
    byCategory: [],
  };
}

export function buildEmptyLlmUsageAuditSnapshot(
  nowMs: number,
  summary?: LlmUsageSummary,
): LlmUsageAuditSnapshot {
  return {
    generatedAt: nowMs,
    ...(summary?.ledgerPath === undefined ? {} : { ledgerPath: summary.ledgerPath }),
    today: buildEmptyLlmUsageWindowStats(),
    last7Days: buildEmptyLlmUsageWindowStats(),
    allTime: buildEmptyLlmUsageWindowStats(summary),
    recentRecords: [],
  };
}

export interface LlmIpcHandlersContext {
  readonly ipc: Pick<IpcServerPort, 'broadcast'> & {
    broadcastLlmUsageAudit?: (audit: LlmUsageAuditSnapshot) => void;
  };
  readonly getUsageLedger: () => UsageLedgerPort | undefined;
  readonly getUsageSummary: () => LlmUsageSummary | undefined;
  readonly getLlmConfig?: () => LlmConfigSnapshot | undefined;
  readonly onLlmConfigRefresh?: () => Promise<LlmConfigSnapshot> | LlmConfigSnapshot;
  readonly onLlmConfigSave?: (
    req: LlmConfigSaveRequest,
  ) => Promise<LlmConfigSaveResult> | LlmConfigSaveResult;
  readonly onLlmConfigTest?: (req: LlmConfigTestRequest) => Promise<LlmConnectivityTestResult>;
  readonly now: () => number;
  readonly log: (message: string) => void;
}

export type LlmIpcServerHandlers = Pick<
  IpcServerHandlers,
  | 'onLlmUsageAuditGet'
  | 'getLlmConfig'
  | 'onLlmConfigRefresh'
  | 'onLlmConfigSave'
  | 'onLlmConfigTest'
>;

export interface LlmIpcHandlersController {
  readonly handlers: LlmIpcServerHandlers;
  readonly getCachedConfigSnapshot: () => LlmConfigSnapshot | undefined;
  readonly getDailyAutoDiagnoseLimit: () => number;
  readonly getUsageAuditSnapshot: (limit?: number) => LlmUsageAuditSnapshot | undefined;
  readonly broadcastLlmConfigSnapshot: (snapshot: LlmConfigSnapshot) => void;
  readonly broadcastLlmUsageAuditUpdate: () => void;
}

/**
 * LLM 配置与用量审计 IPC 处理器工厂：
 * 负责模型配置查询/刷新/保存/连通性测试、用量审计快照查询与广播，
 * 并同步维护 `dailyAutoDiagnoseLimit` 内存缓存供 `L2Coordinator` 零盘开销读取。
 */
export function createLlmIpcHandlers(ctx: LlmIpcHandlersContext): LlmIpcHandlersController {
  let cachedConfigSnapshot: LlmConfigSnapshot | undefined = ctx.getLlmConfig?.();

  const updateCache = (snapshot: LlmConfigSnapshot | undefined): void => {
    if (snapshot !== undefined) {
      cachedConfigSnapshot = snapshot;
    }
  };

  const getUsageAuditSnapshot = (limit?: number): LlmUsageAuditSnapshot | undefined => {
    const ledgerSnapshot = ctx.getUsageLedger()?.getAuditSnapshot?.(
      limit === undefined ? undefined : { limit },
    );
    if (ledgerSnapshot !== undefined) {
      return ledgerSnapshot;
    }
    return buildEmptyLlmUsageAuditSnapshot(ctx.now(), ctx.getUsageSummary());
  };

  const broadcastLlmConfigSnapshot = (snapshot: LlmConfigSnapshot): void => {
    updateCache(snapshot);
    ctx.ipc.broadcast({
      type: 'llm_config_snapshot',
      snapshot,
      ts: ctx.now(),
    });
  };

  const broadcastLlmUsageAuditUpdate = (): void => {
    try {
      const audit = getUsageAuditSnapshot();
      if (audit === undefined) {
        return;
      }
      if (typeof ctx.ipc.broadcastLlmUsageAudit === 'function') {
        ctx.ipc.broadcastLlmUsageAudit(audit);
      } else {
        ctx.ipc.broadcast({
          type: 'llm_usage_audit_update',
          audit,
          ts: ctx.now(),
        });
      }
    } catch (error) {
      ctx.log(`broadcastLlmUsageAuditUpdate failed: ${errorMessage(error)}`);
    }
  };

  const handlers: LlmIpcServerHandlers = {
    onLlmUsageAuditGet: (req) =>
      getUsageAuditSnapshot(req?.limit) ?? buildEmptyLlmUsageAuditSnapshot(ctx.now()),

    ...(ctx.getLlmConfig === undefined
      ? {}
      : {
          getLlmConfig: () => {
            const snapshot = ctx.getLlmConfig?.();
            updateCache(snapshot);
            return snapshot;
          },
        }),

    ...(ctx.onLlmConfigRefresh === undefined
      ? {}
      : {
          onLlmConfigRefresh: async () => {
            const snapshot = await ctx.onLlmConfigRefresh!();
            updateCache(snapshot);
            return snapshot;
          },
        }),

    ...(ctx.onLlmConfigSave === undefined
      ? {}
      : {
          onLlmConfigSave: async (req) => {
            const result = await ctx.onLlmConfigSave!(req);
            if (result.ok) {
              updateCache(result.snapshot ?? ctx.getLlmConfig?.());
            }
            return result;
          },
        }),

    ...(ctx.onLlmConfigTest === undefined
      ? {}
      : {
          onLlmConfigTest: async (req) => {
            try {
              return await ctx.onLlmConfigTest!(req);
            } finally {
              broadcastLlmUsageAuditUpdate();
            }
          },
        }),
  };

  return {
    handlers,
    getCachedConfigSnapshot: () => cachedConfigSnapshot,
    getDailyAutoDiagnoseLimit: () => {
      const snapshot = cachedConfigSnapshot ?? ctx.getLlmConfig?.();
      if (cachedConfigSnapshot === undefined && snapshot !== undefined) {
        cachedConfigSnapshot = snapshot;
      }
      const limit = snapshot?.dailyAutoDiagnoseLimit;
      return typeof limit === 'number' && Number.isFinite(limit)
        ? limit
        : DEFAULT_DAILY_AUTO_DIAGNOSE_LIMIT;
    },
    getUsageAuditSnapshot,
    broadcastLlmConfigSnapshot,
    broadcastLlmUsageAuditUpdate,
  };
}
