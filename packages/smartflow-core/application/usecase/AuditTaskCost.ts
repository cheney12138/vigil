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

  return analyzeTaskCosts({
    sessions,
    subagentRuns,
    days,
    sinceMs,
    nowMs,
    maxTopTasks: options?.maxTopTasks,
  });
}
