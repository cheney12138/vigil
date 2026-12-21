/**
 * 领域模型 · Canonical Trace IR（跨 Agent 统一工程轨迹模型）
 *
 * 依赖规则：纯 TypeScript，零 IO import。
 */
import type { TokenAmount } from "./usage.js";

export type AgentKind =
  | "pi"
  | "multica"
  | "claude"
  | "codex"
  | "antigravity"
  | "workbuddy"
  | "dsh"
  | "copilot";

export type ActionKind =
  | "exec"
  | "file_read"
  | "file_mutate"
  | "search"
  | "mcp"
  | "skill"
  | "other";

export type TurnRole = "user" | "assistant" | "compaction" | "usage";

/** 跨 Agent 统一会话头 */
export interface TraceSession {
  sessionId: string; // '<agent>:<raw_session_id>'
  agent: AgentKind;
  filePath: string;
  cwd?: string;
  projectKey?: string;
  gitBranch?: string;
  title?: string;
  parentSessionId?: string;
  subagentType?: string;
  startedAt: number;
  lastActiveAt: number;
  turnCount: number;
  tokens: TokenAmount;
  costUsd?: number;
}

/** 统一轮次记录 */
export interface TraceTurn {
  turnId: string; // '<session_id>:<entry_id_or_seq>'
  sessionId: string;
  seq: number;
  role: TurnRole;
  timestamp: number;
  model?: string;
  provider?: string;
  textContent?: string;
  stopReason?: string;
  tokens: TokenAmount;
  rawByteOffset?: number;
}

/** 工具调用与执行结果配对记录 */
export interface ToolInvocation {
  invocationId: string; // '<session_id>:<tool_call_id>'
  sessionId: string;
  turnId: string;
  seq: number;
  timestamp: number;
  toolName: string; // normalized: 'bash' | 'read' | 'edit' | 'write' | 'grep' | 'glob' | 'mcp' | 'skill' | 'subagent' | ...
  rawToolName: string;
  actionKind: ActionKind;
  rawCommand?: string; // up to 8KB for exec
  cmdSkeleton?: string;
  primaryTarget?: string;
  argsJson?: string; // up to 4KB
  isError: number; // 0=ok, 1=error, -1=unpaired/interrupted
  exitCode?: number;
  errorFingerprint?: string;
  errorSnippet?: string; // up to 1KB
  durationMs?: number;
  resultBytes?: number;
}

/** 未配对前的工具结果事件 */
export interface ToolResultEvent {
  toolCallId: string;
  timestamp: number;
  isError: boolean;
  exitCode?: number;
  errorSnippet?: string;
  durationMs?: number;
  resultBytes?: number;
}

/** 适配器输出的统一事件流 */
export type CanonicalTraceEvent =
  | { kind: "session_meta"; session: TraceSession }
  | { kind: "turn"; turn: TraceTurn }
  | { kind: "tool_call"; invocation: ToolInvocation }
  | { kind: "tool_result"; sessionId: string; result: ToolResultEvent };

export type SignalType = "trap" | "workflow" | "correction";
export type SignalStatus = "raw" | "promoted" | "dismissed" | "expired";

/** 挖掘信号池条目 */
export interface Signal {
  signalId: string;
  signalType: SignalType;
  projectKey?: string | null;
  fingerprint: string;
  sessionId: string;
  detectedAt: number;
  confidence: number;
  evidenceIds: string[];
  payload: Record<string, unknown>;
  llmVerdict?: Record<string, unknown>;
  status: SignalStatus;
}

export type AssetLevel = "L1_RULE" | "L2_SKILL" | "L3_HOOK";
export type AssetScope = "global" | "project";
export type AssetStatus = "draft" | "active" | "violated" | "upgraded" | "archived";

/** 资产台账条目 */
export interface AssetRecord {
  assetId: string;
  level: AssetLevel;
  scope: AssetScope;
  projectKey?: string | null;
  title: string;
  fingerprint: string;
  signalFingerprint?: string;
  targetPaths: string[];
  contentHash: string;
  status: AssetStatus;
  evidenceSignalIds: string[];
  violationCount: number;
  lastHitAt?: number;
  createdAt: number;
  adoptedAt?: number;
}

/** 策略命中记录（供运行时策略引擎写入与统计） */
export interface PolicyHitRecord {
  hitId: string;
  timestamp: number;
  agent: string;
  projectKey?: string;
  ruleId: string;
  ruleKind:
    | "code_rule"
    | "command_guard"
    | "delivery_contract"
    | "efficiency_guard"
    | "security_guard"
    | "other";
  decision: "deny" | "confirm" | "allow";
  toolName?: string;
  target?: string;
  assetId?: string;
}

/** 策略命中聚合统计行 */
export interface PolicyHitStatRow {
  ruleId: string;
  ruleKind: string;
  denyCount: number;
  confirmCount: number;
  allowCount: number;
  lastHitAt: number;
}

/** 结构化回溯证据包（用于 inspect 与 Phase 2 审批） */
export interface EvidenceBundle {
  signal: Signal;
  session?: TraceSession;
  turns: TraceTurn[];
  invocations: ToolInvocation[];
  relatedSignals: Signal[];
  occurrenceCount: number;
  distinctSessionCount: number;
}

const EXEC_TOOLS = new Set(["bash", "shell", "exec_command", "run_command", "execute_command"]);
const MUTATE_TOOLS = new Set([
  "edit",
  "write",
  "multiedit",
  "apply_patch",
  "replace_file_content",
  "multi_replace_file_content",
  "write_to_file",
  "notebookedit",
]);
const READ_TOOLS = new Set(["read", "view_file", "view_file_outline", "view_code_item"]);
const SEARCH_TOOLS = new Set([
  "grep",
  "glob",
  "find",
  "grep_search",
  "find_by_name",
  "list_dir",
  "websearch",
  "web_search",
  "webfetch",
  "web_fetch",
]);
const SUBAGENT_TOOLS = new Set(["subagent", "agent", "task", "invoke_subagent"]);

/** 统一归一化工具名与行为分类 */
export function normalizeTool(rawToolName: string): { toolName: string; actionKind: ActionKind } {
  const lower = rawToolName.trim().toLowerCase();
  if (!lower) return { toolName: "unknown", actionKind: "other" };

  if (EXEC_TOOLS.has(lower)) {
    return { toolName: "bash", actionKind: "exec" };
  }
  if (MUTATE_TOOLS.has(lower)) {
    const toolName = lower.includes("write") ? "write" : "edit";
    return { toolName, actionKind: "file_mutate" };
  }
  if (READ_TOOLS.has(lower)) {
    return { toolName: "read", actionKind: "file_read" };
  }
  if (SEARCH_TOOLS.has(lower)) {
    const toolName =
      lower.includes("glob") || lower.includes("find") || lower === "list_dir" ? "glob" : "grep";
    return { toolName, actionKind: "search" };
  }
  if (lower === "mcp" || lower.startsWith("mcp__") || lower.startsWith("mcp_")) {
    return { toolName: "mcp", actionKind: "mcp" };
  }
  if (lower === "skill" || lower.startsWith("skill:")) {
    return { toolName: lower, actionKind: "skill" };
  }
  if (SUBAGENT_TOOLS.has(lower)) {
    return { toolName: "subagent", actionKind: "other" };
  }
  return { toolName: lower, actionKind: "other" };
}
