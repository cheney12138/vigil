/**
 * 领域模型 · 会话与轮次
 */
import type { TokenAmount, Cost, ModelId, ProviderId } from "./usage.js";
import type { AttributedTurn } from "./attribution.js";

/** 单轮用量：一条 assistant 消息（或一条 UsageEntry）产生的用量 */
export interface TurnUsage {
  /** pi session entry 的 id（用于回溯定位） */
  entryId: string;
  timestamp: number;
  model: ModelId;
  provider: ProviderId;
  tokens: TokenAmount;
  /** 可选费用（需要 PricingTable 才能算出；session 自带 cost 的直接映射） */
  cost?: Cost;
  /** 来源类型：assistant 消息 / 非对话用量（cache_warm 等）/ 压缩摘要 */
  source: "assistant" | "usage-entry" | "compaction";
  /** usage-entry 的 kind 原值（source 为 usage-entry 时有值） */
  kind?: string;
}

/** 会话概要（列表视图用） */
export interface SessionSummary {
  /** pi session id */
  sessionId: string;
  /** 会话文件绝对路径 */
  file: string;
  /** 会话名（可能为空） */
  name?: string;
  /** 所属 cwd（pi 会话的工作目录） */
  cwd?: string;
  startedAt: number;
  lastActiveAt: number;
  /** 会话来源：pi 默认目录 / multica 托管目录 */
  origin?: string;
  /** 最后一次 assistant 输出摘要（会话回忆线索，可能为空） */
  summary?: string;
  /** 最后一轮问答（q=最近用户提问，a=其后助手回答）；列表回忆的上下文线索 */
  lastQA?: { q?: string; a?: string };
  /** 会话是否仍在运行（最后消息 stopReason=toolUse 或等待模型响应；自然结束=stop 则为 false） */
  live?: boolean;
  /** 该会话消息条数（有用量记录的） */
  turnCount: number;
  /** 双口径合计 */
  tokens: TokenAmount;
  /** 合计费用（按主计价制式） */
  cost?: Cost;
}

/**
 * 交互会话在前、multica 托管在后的稳定分区（组内保持原有时间序）。
 *
 * 为什么在数据层重排而不是渲染时分组：列表选中索引 l.selected 基于 l.rows，
 * 渲染与键盘导航共用同一份数组；若只在视图层分组会导致选中错位。
 */
export const partitionInteractiveFirst = <T extends { origin?: string }>(rows: readonly T[]): T[] => [
  ...rows.filter((r) => r.origin !== "multica"),
  ...rows.filter((r) => r.origin === "multica"),
];

/** 会话明细（下钻视图用）：概要 + 逐轮记录 */
export interface SessionDetail extends SessionSummary {
  turns: AttributedTurn[];
}

/** 会话标识（引用而非内嵌，避免大对象拷贝） */
export interface SessionRef {
  /** pi session id */
  sessionId: string;
  /** 会话文件绝对路径 */
  file: string;
  /** 会话名（可能为空） */
  name?: string;
  /** 所属 cwd（pi 会话的工作目录） */
  cwd?: string;
  /** 会话起始时间（文件创建时间） */
  startedAt: number;
  /** 最近活跃时间（文件修改时间，列表默认排序键） */
  lastActiveAt: number;
  /** 会话来源：pi 默认目录 / multica 托管目录 */
  origin?: string;
  /** 最后一次 assistant 输出摘要（会话回忆线索，可能为空） */
  summary?: string;
  /** 最后一轮问答（q=最近用户提问，a=其后助手回答） */
  lastQA?: { q?: string; a?: string };
  /** 会话是否仍在运行 */
  live?: boolean;
}
