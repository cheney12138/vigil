/**
 * 用例 · 任务级 & 子代理树 0-Token 耗能归因与病灶审计（纯只读）
 */
import {
  analyzeTaskCosts,
  type TaskCostAuditReport,
} from "../../domain/task-cost-analyzer.js";
import type { TraceStore } from "../port/driven/TraceStore.js";

export interface AuditTaskCostOptions {
  days?: number;
  projectKey?: string;
  maxTopTasks?: number;
  nowMs?: number;
}

export function auditTaskCost(
  store: TraceStore,
  options?: AuditTaskCostOptions,
): TaskCostAuditReport {
  const days = options?.days ?? 7;
  const nowMs = options?.nowMs ?? Date.now();
  const sinceMs = nowMs - days * 86_400_000;

  const sessions = store.listSessionsWithData({
    projectKey: options?.projectKey,
    sinceMs,
  });
  const subagentRuns = store.listSubagentRuns({ sinceMs });
  const efficiencyOnlyHits =
    store.listRecentPolicyHits?.({
      sinceMs,
      ruleKind: "efficiency_guard",
      limit: 200,
    }) ?? [];
  const securityGuardHits =
    store.listRecentPolicyHits?.({
      sinceMs,
      ruleKind: "security_guard",
      limit: 200,
    }) ?? [];
  const mergedByHitId = new Map<string, (typeof efficiencyOnlyHits)[number]>();
  for (const hit of efficiencyOnlyHits) {
    mergedByHitId.set(hit.hitId, hit);
  }
  for (const hit of securityGuardHits) {
    if (!mergedByHitId.has(hit.hitId)) {
      mergedByHitId.set(hit.hitId, hit);
    }
  }
  const efficiencyGuardHits = [...mergedByHitId.values()].sort(
    (a, b) => b.timestamp - a.timestamp || a.hitId.localeCompare(b.hitId),
  );

  return analyzeTaskCosts({
    sessions,
    subagentRuns,
    efficiencyGuardHits,
    days,
    sinceMs,
    nowMs,
    maxTopTasks: options?.maxTopTasks,
  });
}
