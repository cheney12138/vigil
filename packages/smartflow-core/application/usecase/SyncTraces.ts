/**
 * 用例 · 增量同步多源会话轨迹（冷启动全量回放 + 日常秒级追尾共用）
 */
import type { AgentKind } from "../../domain/trace.js";
import type { TraceSource } from "../port/driven/TraceSource.js";
import type { TraceStore } from "../port/driven/TraceStore.js";

export interface SyncOptions {
  /** 回溯天数；undefined 或 null 表示全量 (--all) */
  lookbackDays?: number | null;
  /** 清空旧游标与轨迹表后按最新归一化口径全量重建 */
  rebuild?: boolean;
  now?: number;
}

export interface SyncAgentSummary {
  agent: AgentKind;
  discoveredFiles: number;
  syncedFiles: number;
  skippedFiles: number;
  newTurns: number;
  newInvocations: number;
  errors: number;
}

export interface SyncResult {
  durationMs: number;
  lookbackDays: number | null;
  byAgent: SyncAgentSummary[];
  totals: {
    discoveredFiles: number;
    syncedFiles: number;
    skippedFiles: number;
    newTurns: number;
    newInvocations: number;
    errors: number;
  };
}

export class SyncTraces {
  constructor(
    private readonly sources: readonly TraceSource[],
    private readonly store: TraceStore,
  ) {}

  async execute(options: SyncOptions = {}): Promise<SyncResult> {
    const start = Date.now();
    const now = options.now ?? start;
    if (options.rebuild) {
      this.store.resetTraceData();
    }
    const lookbackDays = options.lookbackDays === undefined ? 30 : options.lookbackDays;
    const lookbackSinceMs =
      lookbackDays != null && lookbackDays > 0
        ? now - lookbackDays * 86_400_000
        : undefined;

    const byAgent: SyncAgentSummary[] = [];

    for (const source of this.sources) {
      const files = await source.discoverFiles(lookbackSinceMs);
      let syncedFiles = 0;
      let skippedFiles = 0;
      let newTurns = 0;
      let newInvocations = 0;
      let errors = 0;

      for (const entry of files) {
        const cursor = this.store.getCursor(entry.filePath);
        if (
          cursor &&
          cursor.mtimeMs === entry.mtimeMs &&
          cursor.byteOffset >= entry.fileSize
        ) {
          skippedFiles++;
          continue;
        }

        const fromOffset =
          cursor && entry.fileSize >= cursor.byteOffset ? cursor.byteOffset : 0;
        const resume =
          fromOffset > 0
            ? (this.store.getResumeContext(entry.filePath) ?? undefined)
            : undefined;

        try {
          const batch = await source.readIncremental(entry, fromOffset, resume);
          const nextCursor = {
            filePath: entry.filePath,
            agent: entry.agent,
            fileSize: entry.fileSize,
            mtimeMs: entry.mtimeMs,
            byteOffset: batch.newByteOffset,
            lastSyncedAt: now,
          };
          this.store.commitFileBatch(nextCursor, batch);
          syncedFiles++;
          newTurns += batch.turns.length;
          newInvocations += batch.invocations.length;
        } catch {
          errors++;
        }
      }

      byAgent.push({
        agent: source.agent,
        discoveredFiles: files.length,
        syncedFiles,
        skippedFiles,
        newTurns,
        newInvocations,
        errors,
      });
    }

    const totals = byAgent.reduce(
      (acc, r) => ({
        discoveredFiles: acc.discoveredFiles + r.discoveredFiles,
        syncedFiles: acc.syncedFiles + r.syncedFiles,
        skippedFiles: acc.skippedFiles + r.skippedFiles,
        newTurns: acc.newTurns + r.newTurns,
        newInvocations: acc.newInvocations + r.newInvocations,
        errors: acc.errors + r.errors,
      }),
      {
        discoveredFiles: 0,
        syncedFiles: 0,
        skippedFiles: 0,
        newTurns: 0,
        newInvocations: 0,
        errors: 0,
      },
    );

    return {
      durationMs: Date.now() - start,
      lookbackDays,
      byAgent,
      totals,
    };
  }
}
