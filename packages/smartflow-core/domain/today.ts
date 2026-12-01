/**
 * 领域服务 · 今日看板与按天切片（纯函数）
 *
 * 口径（拍板 2026-11-17）：
 * - 今日总消耗 = 会话轮次 + 子代理 meta 两路合并（子代理消耗不在父会话 turns 里）
 * - 子代理 cacheRead 计入今日总消耗（四分量全并，不做 burn-only 特例）
 * - Top 会话：子代理消耗按 parentSessionId 并入所属会话
 */
import type { DayBucket, Overview, SessionDayRow } from "./aggregate.js";
import { toDayBucket } from "./aggregate.js";
import { addTokenAmount, emptyTokenAmount, type TokenAmount } from "./usage.js";
import { groupSubagentByParent, type SubagentRun, type SubagentTotals } from "./subagent.js";
import { sumSubagentRuns } from "./subagent.js";

/** 单个会话在某天的完整画像：当日轮次消耗 + 归并进来的子代理消耗 */
export interface SessionDayProfile {
  sessionId: string;
  name?: string;
  cwd?: string;
  origin?: string;
  turnCount: number;
  /** 当日轮次消耗（不含子代理） */
  tokens: TokenAmount;
  /** 归并到该会话的子代理（当日派发的） */
  subagentRuns: SubagentRun[];
  subagentTotals?: SubagentTotals;
  /** 会话+子代理四分量合并（排序与展示口径） */
  merged: TokenAmount;
}

/** 某一天的完整切片：会话 + 子代理 + 合并总量 */
export interface DaySlice {
  day: DayBucket;
  sessions: SessionDayProfile[];
  runs: SubagentRun[];
  runTotals: SubagentTotals;
  /** 会话+子代理四分量合并总量（今日总消耗口径） */
  merged: TokenAmount;
  turnCount: number;
}

/** burn + cache 四分量求和（展示排序用的统一强度量） */
export const mergedTotalOf = (t: TokenAmount): number =>
  t.burn.input + t.burn.output + t.cache.read + t.cache.write;

/**
 * 构建某一天的切片（纯函数）。
 * @param day "YYYY-MM-DD"
 */
export const buildDaySlice = (ov: Overview, day: DayBucket): DaySlice => {
  const rows = ov.byDayBySession[day] ?? [];
  const runs = ov.subagentRuns.filter((r) => toDayBucket(r.timestamp) === day);
  const byParent = groupSubagentByParent(runs);

  const sessions: SessionDayProfile[] = rows
    .map((row) => {
      const sub = byParent.get(row.sessionId);
      const merged = sub ? addTokenAmount(row.tokens, sub.totals.tokens) : row.tokens;
      return {
        sessionId: row.sessionId,
        name: row.name,
        cwd: row.cwd,
        origin: row.origin,
        turnCount: row.turnCount,
        tokens: row.tokens,
        subagentRuns: sub?.runs ?? [],
        subagentTotals: sub?.totals,
        merged,
      };
    })
    .sort((a, b) => mergedTotalOf(b.merged) - mergedTotalOf(a.merged));

  // 孤儿子代理（父会话当日无轮次记录，比如父会话在水位线前启动）：单独成行，不丢账
  const knownParents = new Set(rows.map((r) => r.sessionId));
  for (const [parent, sub] of byParent) {
    if (knownParents.has(parent)) continue;
    sessions.push({
      sessionId: parent,
      turnCount: 0,
      tokens: emptyTokenAmount(),
      subagentRuns: sub.runs,
      subagentTotals: sub.totals,
      merged: sub.totals.tokens,
    });
  }
  sessions.sort((a, b) => mergedTotalOf(b.merged) - mergedTotalOf(a.merged));

  let sessionTokens: TokenAmount = emptyTokenAmount();
  let turnCount = 0;
  for (const s of sessions) {
    sessionTokens = addTokenAmount(sessionTokens, s.tokens);
    turnCount += s.turnCount;
  }

  return {
    day,
    sessions,
    runs,
    runTotals: sumSubagentRuns(runs),
    merged: addTokenAmount(sessionTokens, sumSubagentRuns(runs).tokens),
    turnCount,
  };
};

/** 今日切片（now 允许注入以便测试） */
export const buildTodaySlice = (ov: Overview, now = Date.now()): DaySlice =>
  buildDaySlice(ov, toDayBucket(now));

/** Overview 覆盖的全部天（升序），含只有子代理没有会话轮次的天 */
export const allDaysOf = (ov: Overview): DayBucket[] => {
  const set = new Set<DayBucket>([...Object.keys(ov.byDayBySession), ...ov.subagentRuns.map((r) => toDayBucket(r.timestamp))]);
  return [...set].sort();
};
