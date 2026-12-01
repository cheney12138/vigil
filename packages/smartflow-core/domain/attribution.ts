/**
 * 领域模型 · 会话归因（Attribution）
 *
 * 回答"钱花在什么动作上"：不是底层 usage 数字（catboss 已做），而是
 * 「哪些动作导致的消耗」—— 工具密度、思考占比、最贵轮次。
 * 全部纯函数，输入是带工具信息的轮次，输出是聚合视图。
 */
import type { TurnUsage } from "./session.js";
import type { TokenAmount } from "./usage.js";
import { addTokenAmount, emptyTokenAmount } from "./usage.js";

/** 带工具上下文的轮次（driven 层从 session JSONL 归一化时填充） */
export interface AttributedTurn extends TurnUsage {
  /** 本轮发起的工具调用名列表（assistant 消息 content 里的 toolCall） */
  toolNames: string[];
  /** 工具调用的短参数摘要（如 bash 的命令前 40 字符），与 toolNames 一一对应 */
  toolSummaries: string[];
}

/** 工具归因行：某工具在会话中的消耗画像 */
export interface ToolAttributionRow {
  tool: string;
  callCount: number;
  /** 关联轮次的 token 合计（该工具参与的轮次，可能与其他工具重叠轮次） */
  tokens: TokenAmount;
  /** 平均每次调用的真实消耗（input+output） */
  avgBurnPerCall: number;
}

/** 消耗大头拆解（真实消耗口径） */
export interface BurnBreakdown {
  /** 思考 token 合计（output 子集） */
  reasoning: number;
  /** 工具调用轮次的 burn 合计 */
  toolTurnBurn: number;
  /** 纯文本轮次（无工具）的 burn 合计 */
  plainTurnBurn: number;
  burnTotal: number;
}

/** 会话归因总览 */
export interface SessionAttribution {
  /** 会话持续时间（首轮到末轮，ms）；单轮会话为 0 */
  durationMs: number;
  breakdown: BurnBreakdown;
  tools: ToolAttributionRow[];
  /** 最贵的轮次（按真实消耗倒序，取前 N） */
  topTurns: Array<{ turn: AttributedTurn; burn: number }>;
}

/** 真实消耗（in+out）纯函数 */
export const burnOf = (t: TokenAmount): number => t.burn.input + t.burn.output;

/**
 * 归因聚合（纯函数）。
 * 归因口径说明：工具行按"该工具出现的轮次"归集 burn，一轮多工具会在多行重复出现，
 * 因此 tools 的 burn 总和 ≠ 会话 burn 总和 —— 行间的对比意义是"密度"（avgBurnPerCall），
 * 不是份额加总。展示层不得把 tools 的 tokens 相加当总量。
 */
export const attributeSession = (turns: readonly AttributedTurn[]): SessionAttribution => {
  if (turns.length === 0) {
    return { durationMs: 0, breakdown: { reasoning: 0, toolTurnBurn: 0, plainTurnBurn: 0, burnTotal: 0 }, tools: [], topTurns: [] };
  }

  const first = turns[0].timestamp;
  const last = turns[turns.length - 1].timestamp;
  const durationMs = Math.max(0, last - first);

  let reasoning = 0;
  let toolTurnBurn = 0;
  let plainTurnBurn = 0;
  const toolMap = new Map<string, { callCount: number; tokens: TokenAmount; burn: number }>();

  for (const t of turns) {
    const burn = burnOf(t.tokens);
    reasoning += t.tokens.burn.reasoning ?? 0;
    if (t.toolNames.length > 0) {
      toolTurnBurn += burn;
      for (const name of t.toolNames) {
        const e = toolMap.get(name) ?? { callCount: 0, tokens: emptyTokenAmount(), burn: 0 };
        e.callCount += 1;
        e.tokens = addTokenAmount(e.tokens, t.tokens);
        e.burn += burn;
        toolMap.set(name, e);
      }
    } else {
      plainTurnBurn += burn;
    }
  }

  const tools: ToolAttributionRow[] = [...toolMap.entries()]
    .map(([tool, e]) => ({
      tool,
      callCount: e.callCount,
      tokens: e.tokens,
      avgBurnPerCall: Math.round(e.burn / e.callCount),
    }))
    .sort((a, b) => b.avgBurnPerCall * b.callCount - a.avgBurnPerCall * a.callCount);

  const topTurns = [...turns]
    .map((turn) => ({ turn, burn: burnOf(turn.tokens) }))
    .sort((a, b) => b.burn - a.burn)
    .slice(0, 5);

  return {
    durationMs,
    breakdown: { reasoning, toolTurnBurn, plainTurnBurn, burnTotal: toolTurnBurn + plainTurnBurn },
    tools,
    topTurns,
  };
};
