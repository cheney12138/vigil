// ============================================================================
// JsonlUsageLedger — Append-only 的 LLM 用量 / 缓存命中审计账本
//
// 设计红线：
//   1. 每次 L2 调用（本地命中 / 远程调用 / 降级）都必须留痕：谁、何时、
//      因为什么触发、消耗多少 token、命中多少 prefix cache、耗时多久。
//   2. 账本是 append-only JSONL：一行一条记录，进程重启后按行容错回放，
//      坏行 / 空行直接跳过，绝不让历史账本拖垮启动。
//   3. 绝不记录 apiKey / authorization header——只记录模型与服务名。
// ============================================================================

import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import type {
  LlmCacheOutcome,
  LlmUsageAuditSnapshot,
  LlmUsageCategoryBreakdown,
  LlmUsageRecord,
  LlmUsageSummary,
  LlmUsageWindowStats,
  UsageLedgerPort,
} from '../../ports/index.js';

import { defaultPulseStateDir } from './file-semantic-cache.js';

const OUTCOMES: readonly LlmCacheOutcome[] = ['local_hit', 'remote_call', 'degraded'];
const UNKNOWN_MODEL = 'unknown';
const MAX_RETAINED_RECORDS = 5000;
const DEFAULT_RECENT_LIMIT = 200;
const MAX_RECENT_LIMIT = 500;
const CATEGORY_GUARANTEE_MIN = 10;
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

export interface LlmUsageReasonDescriptor {
  readonly reason: string;
  readonly label: string;
  readonly triggerNote: string;
}

const KNOWN_REASON_MAP = new Map<string, LlmUsageReasonDescriptor>([
  [
    'project_retrospective',
    {
      reason: 'project_retrospective',
      label: '项目深度复盘',
      triggerNote: '仅手动点击复盘时触发',
    },
  ],
  [
    'alert_review',
    {
      reason: 'alert_review',
      label: '异常告警诊断',
      triggerNote: '出现红色异常或卡死时自动触发',
    },
  ],
  [
    'episode_closed',
    {
      reason: 'episode_closed',
      label: '片段复盘诊断',
      triggerNote: '高耗时或异常执行片段结束后触发',
    },
  ],
  [
    'manual_request',
    {
      reason: 'manual_request',
      label: '灵动岛手动解读',
      triggerNote: '点击灵动岛 AI 图标时触发',
    },
  ],
  [
    'distill_semantic_judge',
    {
      reason: 'distill_semantic_judge',
      label: '经验语义精判',
      triggerNote: '闲时或手动触发纠偏片段精判',
    },
  ],
  [
    'asset_review',
    {
      reason: 'asset_review',
      label: '经验 AI 复核',
      triggerNote: '在经验卡片点击 AI 复核时触发',
    },
  ],
  [
    'asset_refine',
    {
      reason: 'asset_refine',
      label: '经验追问改写',
      triggerNote: '在经验卡片发起追问微调时触发',
    },
  ],
  [
    'connectivity_test',
    {
      reason: 'connectivity_test',
      label: '模型连通测试',
      triggerNote: '在设置页点击测试连通时触发',
    },
  ],
  [
    'btw_side_ask',
    {
      reason: 'btw_side_ask',
      label: '灵动岛旁路提问',
      triggerNote: '仅主动输入 /btw 或点击「问一句」时触发',
    },
  ],
]);

const OTHER_REASON_DESCRIPTOR: LlmUsageReasonDescriptor = {
  reason: 'other',
  label: '其他 AI 调用',
  triggerNote: '其他模型请求',
};

/** 将原始 reason 标准化为大白话中文场景标签与触发说明。 */
export function describeLlmUsageReason(reason: string): LlmUsageReasonDescriptor {
  const normalized = reason.trim();
  return KNOWN_REASON_MAP.get(normalized) ?? OTHER_REASON_DESCRIPTOR;
}

export interface JsonlUsageLedgerOptions {
  readonly filePath?: string;
  /** 账本里还没有任何有效模型时，summary.model 的兜底值。 */
  readonly defaultModel?: string;
}

interface MutableStats {
  remoteCalls: number;
  localCacheHits: number;
  degradedCalls: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  promptCacheHitTokens: number;
  totalRemoteLatencyMs: number;
  lastCallAt?: number;
}

interface LedgerTotals extends MutableStats {
  lastModel?: string;
}

interface CategoryTotals extends MutableStats {
  readonly reason: string;
  readonly label: string;
  readonly triggerNote: string;
}

function emptyStats(): MutableStats {
  return {
    remoteCalls: 0,
    localCacheHits: 0,
    degradedCalls: 0,
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    promptCacheHitTokens: 0,
    totalRemoteLatencyMs: 0,
  };
}

function emptyTotals(): LedgerTotals {
  return emptyStats();
}

function applyEntryToStats(stats: MutableStats, entry: LlmUsageRecord): void {
  switch (entry.outcome) {
    case 'remote_call':
      stats.remoteCalls += 1;
      stats.totalRemoteLatencyMs += Math.max(0, entry.latencyMs);
      break;
    case 'local_hit':
      stats.localCacheHits += 1;
      break;
    case 'degraded':
      stats.degradedCalls += 1;
      break;
  }

  stats.promptTokens += Math.max(0, entry.promptTokens);
  stats.completionTokens += Math.max(0, entry.completionTokens);
  stats.totalTokens += Math.max(0, entry.totalTokens);
  stats.promptCacheHitTokens += Math.max(0, entry.promptCacheHitTokens);

  if (Number.isFinite(entry.ts)) {
    stats.lastCallAt =
      stats.lastCallAt === undefined ? entry.ts : Math.max(stats.lastCallAt, entry.ts);
  }
}

function applyEntryToCategoryMap(
  categories: Map<string, CategoryTotals>,
  entry: LlmUsageRecord,
): void {
  const desc = describeLlmUsageReason(entry.reason);
  let bucket = categories.get(desc.reason);
  if (bucket === undefined) {
    bucket = {
      ...emptyStats(),
      reason: desc.reason,
      label: desc.label,
      triggerNote: desc.triggerNote,
    };
    categories.set(desc.reason, bucket);
  }
  applyEntryToStats(bucket, entry);
}

function buildWindowStats(
  stats: MutableStats,
  categories: ReadonlyMap<string, CategoryTotals>,
): LlmUsageWindowStats {
  const byCategory: LlmUsageCategoryBreakdown[] = Array.from(categories.values()).map((cat) => ({
    reason: cat.reason,
    label: cat.label,
    triggerNote: cat.triggerNote,
    remoteCalls: cat.remoteCalls,
    localCacheHits: cat.localCacheHits,
    degradedCalls: cat.degradedCalls,
    promptTokens: cat.promptTokens,
    completionTokens: cat.completionTokens,
    totalTokens: cat.totalTokens,
    promptCacheHitTokens: cat.promptCacheHitTokens,
    avgLatencyMs: cat.remoteCalls > 0 ? Math.round(cat.totalRemoteLatencyMs / cat.remoteCalls) : 0,
    ...(cat.lastCallAt !== undefined ? { lastCallAt: cat.lastCallAt } : {}),
  }));

  byCategory.sort((a, b) => {
    if (b.totalTokens !== a.totalTokens) {
      return b.totalTokens - a.totalTokens;
    }
    const callsA = a.remoteCalls + a.degradedCalls + a.localCacheHits;
    const callsB = b.remoteCalls + b.degradedCalls + b.localCacheHits;
    if (callsB !== callsA) {
      return callsB - callsA;
    }
    return a.reason.localeCompare(b.reason);
  });

  return {
    remoteCalls: stats.remoteCalls,
    localCacheHits: stats.localCacheHits,
    degradedCalls: stats.degradedCalls,
    promptTokens: stats.promptTokens,
    completionTokens: stats.completionTokens,
    totalTokens: stats.totalTokens,
    promptCacheHitTokens: stats.promptCacheHitTokens,
    avgLatencyMs:
      stats.remoteCalls > 0 ? Math.round(stats.totalRemoteLatencyMs / stats.remoteCalls) : 0,
    ...(stats.lastCallAt !== undefined ? { lastCallAt: stats.lastCallAt } : {}),
    byCategory,
  };
}

function aggregateWindowFromRecords(records: readonly LlmUsageRecord[]): LlmUsageWindowStats {
  const stats = emptyStats();
  const categories = new Map<string, CategoryTotals>();
  for (const entry of records) {
    applyEntryToStats(stats, entry);
    applyEntryToCategoryMap(categories, entry);
  }
  return buildWindowStats(stats, categories);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function readCount(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined;
  return value;
}

function readText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** 把一行 JSONL 复原成 LlmUsageRecord；结构不合法则返回 undefined（跳过坏行）。 */
function parseRecord(line: string): LlmUsageRecord | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return undefined;
  }

  const record = asRecord(parsed);
  if (record === undefined) return undefined;

  const ts = readCount(record['ts']);
  const outcome = readText(record['outcome']);
  const model = readText(record['model']);
  const sessionId = readText(record['sessionId']);
  const targetId = readText(record['targetId']);
  if (ts === undefined || outcome === undefined || model === undefined) return undefined;
  if (sessionId === undefined || targetId === undefined) return undefined;
  if (!OUTCOMES.includes(outcome as LlmCacheOutcome)) return undefined;

  const provider = readText(record['provider']) ?? UNKNOWN_MODEL;
  const reason = readText(record['reason']) ?? UNKNOWN_MODEL;
  const contentHash = readText(record['contentHash']);
  const verified = readText(record['verified']);

  return {
    ts,
    provider,
    model,
    sessionId,
    targetId,
    reason,
    outcome: outcome as LlmCacheOutcome,
    promptTokens: readCount(record['promptTokens']) ?? 0,
    completionTokens: readCount(record['completionTokens']) ?? 0,
    totalTokens: readCount(record['totalTokens']) ?? 0,
    promptCacheHitTokens: readCount(record['promptCacheHitTokens']) ?? 0,
    latencyMs: readCount(record['latencyMs']) ?? 0,
    ...(contentHash !== undefined ? { contentHash } : {}),
    ...(verified !== undefined ? { verified } : {}),
  };
}

/**
 * JSONL 审计账本 + 内存聚合器。单进程内同步写，天然幂等于「追加」语义。
 */
export class JsonlUsageLedger implements UsageLedgerPort {
  readonly filePath: string;
  readonly defaultModel: string;

  private totals: LedgerTotals = emptyTotals();
  private readonly allTimeCategories = new Map<string, CategoryTotals>();
  private readonly retainedEntries: LlmUsageRecord[] = [];

  constructor(options: JsonlUsageLedgerOptions = {}) {
    this.filePath = options.filePath ?? path.join(defaultPulseStateDir(), 'usage-ledger.jsonl');
    this.defaultModel = readText(options.defaultModel) ?? UNKNOWN_MODEL;
    this.replay();
  }

  record(entry: LlmUsageRecord): void {
    this.apply(entry);
    if (this.retainedEntries.length > MAX_RETAINED_RECORDS) {
      this.retainedEntries.splice(0, this.retainedEntries.length - MAX_RETAINED_RECORDS);
    }
    try {
      mkdirSync(path.dirname(this.filePath), { recursive: true });
      appendFileSync(this.filePath, `${JSON.stringify(entry)}\n`, 'utf8');
    } catch {
      // 账本写盘失败不得中断诊断（内存聚合仍然准确）。
    }
  }

  getSummary(): LlmUsageSummary {
    const totals = this.totals;
    return {
      model: totals.lastModel ?? this.defaultModel,
      remoteCalls: totals.remoteCalls,
      localCacheHits: totals.localCacheHits,
      degradedCalls: totals.degradedCalls,
      promptTokens: totals.promptTokens,
      completionTokens: totals.completionTokens,
      totalTokens: totals.totalTokens,
      promptCacheHitTokens: totals.promptCacheHitTokens,
      avgLatencyMs:
        totals.remoteCalls > 0 ? Math.round(totals.totalRemoteLatencyMs / totals.remoteCalls) : 0,
      ...(totals.lastCallAt !== undefined ? { lastCallAt: totals.lastCallAt } : {}),
      ledgerPath: this.filePath,
    };
  }

  getAuditSnapshot(options?: {
    readonly limit?: number;
    readonly nowMs?: number;
  }): LlmUsageAuditSnapshot {
    const nowMs =
      options?.nowMs !== undefined && Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
    const d = new Date(nowMs);
    d.setHours(0, 0, 0, 0);
    const todayStart = d.getTime();
    const last7DaysStart = nowMs - SEVEN_DAYS_MS;

    const rawLimit = options?.limit;
    const limit =
      typeof rawLimit === 'number' && Number.isFinite(rawLimit)
        ? Math.max(1, Math.min(MAX_RECENT_LIMIT, Math.floor(rawLimit)))
        : DEFAULT_RECENT_LIMIT;

    const todayEntries: LlmUsageRecord[] = [];
    const last7DaysEntries: LlmUsageRecord[] = [];
    for (const entry of this.retainedEntries) {
      if (entry.ts >= todayStart) {
        todayEntries.push(entry);
      }
      if (entry.ts >= last7DaysStart) {
        last7DaysEntries.push(entry);
      }
    }

    const sortedIndexed = this.retainedEntries
      .map((entry, index) => ({
        entry,
        index,
        category: describeLlmUsageReason(entry.reason).reason,
      }))
      .sort((a, b) =>
        b.entry.ts !== a.entry.ts ? b.entry.ts - a.entry.ts : b.index - a.index,
      );

    const selected = sortedIndexed.slice(0, limit);
    const shouldGuaranteeCategories =
      rawLimit === undefined || limit >= CATEGORY_GUARANTEE_MIN;

    if (shouldGuaranteeCategories && sortedIndexed.length > selected.length) {
      const selectedIndexes = new Set<number>(selected.map((item) => item.index));
      const categoryCounts = new Map<string, number>();
      for (const item of selected) {
        categoryCounts.set(item.category, (categoryCounts.get(item.category) ?? 0) + 1);
      }

      const presentCategories = new Set<string>(sortedIndexed.map((item) => item.category));
      const needsBackfill = Array.from(presentCategories).some(
        (cat) => (categoryCounts.get(cat) ?? 0) < CATEGORY_GUARANTEE_MIN,
      );

      if (needsBackfill) {
        for (const item of sortedIndexed) {
          if (selectedIndexes.has(item.index)) continue;
          const count = categoryCounts.get(item.category) ?? 0;
          if (count >= CATEGORY_GUARANTEE_MIN) continue;
          selected.push(item);
          selectedIndexes.add(item.index);
          categoryCounts.set(item.category, count + 1);
        }
        selected.sort((a, b) =>
          b.entry.ts !== a.entry.ts ? b.entry.ts - a.entry.ts : b.index - a.index,
        );
      }
    }

    const recentRecords = selected.map((item) => item.entry);

    return {
      generatedAt: nowMs,
      ledgerPath: this.filePath,
      today: aggregateWindowFromRecords(todayEntries),
      last7Days: aggregateWindowFromRecords(last7DaysEntries),
      allTime: buildWindowStats(this.totals, this.allTimeCategories),
      recentRecords,
    };
  }

  // --- internals -----------------------------------------------------------

  /** 启动回放：按行容错解析，坏行 / 空行静默跳过。 */
  private replay(): void {
    let raw: string;
    try {
      raw = readFileSync(this.filePath, 'utf8');
    } catch {
      return;
    }

    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (trimmed.length === 0) continue;
      const entry = parseRecord(trimmed);
      if (entry === undefined) continue;
      this.apply(entry);
    }

    if (this.retainedEntries.length > MAX_RETAINED_RECORDS) {
      this.retainedEntries.splice(0, this.retainedEntries.length - MAX_RETAINED_RECORDS);
    }
  }

  /** 单条记录喂进聚合器（回放与实时写入共用同一套归并逻辑）。 */
  private apply(entry: LlmUsageRecord): void {
    applyEntryToStats(this.totals, entry);
    applyEntryToCategoryMap(this.allTimeCategories, entry);
    this.retainedEntries.push(entry);
    if (this.retainedEntries.length > MAX_RETAINED_RECORDS + 512) {
      this.retainedEntries.splice(0, this.retainedEntries.length - MAX_RETAINED_RECORDS);
    }

    const model = readText(entry.model);
    if (model !== undefined) {
      this.totals.lastModel = model;
    }
  }
}
