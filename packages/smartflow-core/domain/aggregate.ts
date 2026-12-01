/**
 * 领域服务 · 聚合（纯函数）
 *
 * M1 验收核心：这里的输出必须能与 pi footer /session 对账。
 * 全部是确定性纯函数，可直接单测。
 */
import type { SessionDetail, SessionSummary, TurnUsage } from "./session.js";
import { addTokenAmount, emptyTokenAmount, type Cost, type ModelId, type TokenAmount } from "./usage.js";
import { attributeSession, type SessionAttribution } from "./attribution.js";
import type { SubagentRun } from "./subagent.js";

/** 时间分桶粒度 */
export type DayBucket = string; // "YYYY-MM-DD"

/** 按模型聚合的一行 */
export interface ModelUsageRow {
  model: ModelId;
  turnCount: number;
  tokens: TokenAmount;
  cost?: Cost;
}

/** 按天聚合的一行 */
export interface DailyUsageRow {
  day: DayBucket;
  tokens: TokenAmount;
  cost?: Cost;
}

/** 某一天里某个会话的消耗切片（今日看板 TopN / 按天下钻共用）。
 *  注意：会话跨天时每日切片之和 = 会话累计 —— 切片来自逐轮 timestamp 归桶。 */
export interface SessionDayRow {
  day: DayBucket;
  sessionId: string;
  name?: string;
  cwd?: string;
  origin?: string;
  turnCount: number;
  tokens: TokenAmount;
}

/** 全量概览（TUI 列表与 Web 首屏共用的同一份数据） */
export interface Overview {
  sessions: SessionSummary[];
  /** 选中范围内的合计 */
  total: {
    tokens: TokenAmount;
    cost?: Cost;
    sessionCount: number;
    turnCount: number;
  };
  byModel: ModelUsageRow[];
  byDay: DailyUsageRow[];
  /** 全语料归因（跨会话聚合）：消耗大头拆解/工具排行/最贵轮次 —— 总览页与 TUI 共用，零额外扫描（GetOverview 顺手算） */
  attribution: SessionAttribution;
  /** 统计覆盖的时间窗 */
  range: { from: number; to: number };
  /** 按天×会话的消耗矩阵（今日看板 TopN、按天下钻共用同一份） */
  byDayBySession: Record<DayBucket, SessionDayRow[]>;
  /** 子代理派发记录（水位线后；独立进程，消耗不在会话 turns 里，此处是唯一账本） */
  subagentRuns: SubagentRun[];
}

/** 把逐轮用量聚合成 TokenAmount（纯函数） */
export const sumTurnTokens = (turns: readonly TurnUsage[]): TokenAmount =>
  turns.reduce((acc, t) => addTokenAmount(acc, t.tokens), emptyTokenAmount());

/** 费用合并：unit 不同则不合并（返回 undefined 由上层处理口径冲突） */
export const sumCosts = (costs: readonly (Cost | undefined)[]): Cost | undefined => {
  const defined = costs.filter((c): c is Cost => c != null);
  if (defined.length === 0) return undefined;
  const units = new Set(defined.map((c) => c.unit));
  if (units.size > 1) return undefined; // 口径冲突：不给出误导性合计
  return defined.reduce((acc, c) => ({ amount: acc.amount + c.amount, unit: c.unit }), {
    amount: 0,
    unit: defined[0].unit,
  });
};

/** 按模型聚合（纯函数） */
export const groupByModel = (turns: readonly TurnUsage[]): ModelUsageRow[] => {
  const map = new Map<ModelId, ModelUsageRow>();
  for (const t of turns) {
    const row = map.get(t.model) ?? {
      model: t.model,
      turnCount: 0,
      tokens: emptyTokenAmount(),
      cost: undefined,
    };
    row.turnCount += 1;
    row.tokens = addTokenAmount(row.tokens, t.tokens);
    row.cost = sumCosts([row.cost, t.cost]) ?? row.cost;
    map.set(t.model, row);
  }
  return [...map.values()].sort((a, b) => b.turnCount - a.turnCount);
};

/** 按天聚合（纯函数，day 取本地时区） */
export const groupByDay = (turns: readonly TurnUsage[]): DailyUsageRow[] => {
  const map = new Map<DayBucket, DailyUsageRow>();
  for (const t of turns) {
    const day = toDayBucket(t.timestamp);
    const row = map.get(day) ?? { day, tokens: emptyTokenAmount(), cost: undefined };
    row.tokens = addTokenAmount(row.tokens, t.tokens);
    row.cost = sumCosts([row.cost, t.cost]) ?? row.cost;
    map.set(day, row);
  }
  return [...map.values()].sort((a, b) => (a.day < b.day ? -1 : 1));
};

/** 由单会话明细生成概要（纯函数） */
export const toSummary = (detail: SessionDetail): SessionSummary => {
  const { turns, ...rest } = detail;
  void turns;
  return rest;
};

/** 时间戳 → "YYYY-MM-DD"（本地时区，纯函数） */
export const toDayBucket = (ts: number): DayBucket => {
  const d = new Date(ts);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${mm}-${dd}`;
};
