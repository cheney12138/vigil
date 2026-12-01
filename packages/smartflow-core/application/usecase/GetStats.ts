/**
 * 用例 · 多维统计概览
 */
import type { StatsReport, TraceStore } from "../port/driven/TraceStore.js";

export interface GetStatsOptions {
  days?: number | null;
  rawErrors?: boolean;
  now?: number;
}

export class GetStats {
  constructor(private readonly store: TraceStore) {}

  execute(options: GetStatsOptions = {}): StatsReport {
    const days = options.days === undefined ? 30 : options.days;
    const now = options.now ?? Date.now();
    const sinceMs =
      days != null && days > 0 ? now - days * 86_400_000 : undefined;
    return this.store.getStats(sinceMs, days, {
      rawErrors: options.rawErrors ?? false,
    });
  }
}
