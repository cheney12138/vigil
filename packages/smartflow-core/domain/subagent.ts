/**
 * 领域模型 · 子代理派发（SubagentRun）
 *
 * 数据源：sessions/<project>/subagent-artifacts/<runId>_<agent>_meta.json（pi-subagents 落盘）。
 * 关键事实：子代理是独立 pi 进程，其消耗**不在父会话 JSONL 的 turns 里**；
 * meta.json 是唯一带用量的账本（usage 四分量 + cost + turns + timestamp + parentSessionId）。
 */
import type { TokenAmount } from "./usage.js";

/** 一次子代理派发的完整档案 */
export interface SubagentRun {
  runId: string;
  /** 父会话 id（用于把子代理消耗归并进所属会话） */
  parentSessionId: string;
  /** agent 名（scout / worker / reviewer-local / oracle …） */
  agent: string;
  model: string;
  tokens: TokenAmount;
  /** 美元估算（meta 自带） */
  cost?: number;
  /** 子代理自己的轮次 */
  turns: number;
  /** 非 0 = 失败（失败的消耗也算账） */
  exitCode: number;
  timestamp: number;
}

/** 子代理汇总（今日看板 / 会话明细共用） */
export interface SubagentTotals {
  calls: number;
  ok: number;
  tokens: TokenAmount;
  cost?: number;
  turns: number;
}

export const sumSubagentRuns = (runs: readonly SubagentRun[]): SubagentTotals => {
  const tokens = { burn: { input: 0, output: 0 }, cache: { read: 0, write: 0 } };
  let cost: number | undefined;
  let turns = 0;
  let ok = 0;
  for (const r of runs) {
    tokens.burn.input += r.tokens.burn.input;
    tokens.burn.output += r.tokens.burn.output;
    tokens.cache.read += r.tokens.cache.read;
    tokens.cache.write += r.tokens.cache.write;
    turns += r.turns;
    if (r.exitCode === 0) ok += 1;
    if (r.cost != null) cost = (cost ?? 0) + r.cost;
  }
  return { calls: runs.length, ok, tokens, cost, turns };
};

/** 按 agent 名分组（按消耗倒序），供看板的子代理排行 */
export interface AgentUsageRow {
  agent: string;
  totals: SubagentTotals;
}

export const groupSubagentByAgent = (runs: readonly SubagentRun[]): AgentUsageRow[] => {
  const map = new Map<string, SubagentRun[]>();
  for (const r of runs) {
    const arr = map.get(r.agent) ?? [];
    arr.push(r);
    map.set(r.agent, arr);
  }
  return [...map.entries()]
    .map(([agent, arr]) => ({ agent, totals: sumSubagentRuns(arr) }))
    .sort((a, b) => burnOfTotals(b.totals) - burnOfTotals(a.totals));
};

const burnOfTotals = (t: SubagentTotals): number => t.tokens.burn.input + t.tokens.burn.output;

/** 按 parentSessionId 归组：派发计数 + 消耗（Top10 并账用） */
export const groupSubagentByParent = (runs: readonly SubagentRun[]): Map<string, { runs: SubagentRun[]; totals: SubagentTotals }> => {
  const map = new Map<string, SubagentRun[]>();
  for (const r of runs) {
    const arr = map.get(r.parentSessionId) ?? [];
    arr.push(r);
    map.set(r.parentSessionId, arr);
  }
  return new Map([...map.entries()].map(([k, arr]) => [k, { runs: arr, totals: sumSubagentRuns(arr) }]));
};
