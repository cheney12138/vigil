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
  LlmUsageRecord,
  LlmUsageSummary,
  UsageLedgerPort,
} from '../../ports/index.js';

import { defaultPulseStateDir } from './file-semantic-cache.js';

const OUTCOMES: readonly LlmCacheOutcome[] = ['local_hit', 'remote_call', 'degraded'];
const UNKNOWN_MODEL = 'unknown';

export interface JsonlUsageLedgerOptions {
  readonly filePath?: string;
  /** 账本里还没有任何有效模型时，summary.model 的兜底值。 */
  readonly defaultModel?: string;
}

interface LedgerTotals {
  remoteCalls: number;
  localCacheHits: number;
  degradedCalls: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  promptCacheHitTokens: number;
  totalRemoteLatencyMs: number;
  lastCallAt?: number;
  lastModel?: string;
}

function emptyTotals(): LedgerTotals {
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

  constructor(options: JsonlUsageLedgerOptions = {}) {
    this.filePath = options.filePath ?? path.join(defaultPulseStateDir(), 'usage-ledger.jsonl');
    this.defaultModel = readText(options.defaultModel) ?? UNKNOWN_MODEL;
    this.replay();
  }

  record(entry: LlmUsageRecord): void {
    this.apply(entry);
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
  }

  /** 单条记录喂进聚合器（回放与实时写入共用同一套归并逻辑）。 */
  private apply(entry: LlmUsageRecord): void {
    const totals = this.totals;

    switch (entry.outcome) {
      case 'remote_call':
        totals.remoteCalls += 1;
        totals.totalRemoteLatencyMs += Math.max(0, entry.latencyMs);
        break;
      case 'local_hit':
        totals.localCacheHits += 1;
        break;
      case 'degraded':
        totals.degradedCalls += 1;
        break;
    }

    totals.promptTokens += Math.max(0, entry.promptTokens);
    totals.completionTokens += Math.max(0, entry.completionTokens);
    totals.totalTokens += Math.max(0, entry.totalTokens);
    totals.promptCacheHitTokens += Math.max(0, entry.promptCacheHitTokens);

    if (Number.isFinite(entry.ts)) {
      totals.lastCallAt =
        totals.lastCallAt === undefined ? entry.ts : Math.max(totals.lastCallAt, entry.ts);
    }

    const model = readText(entry.model);
    if (model !== undefined) {
      totals.lastModel = model;
    }
  }
}
