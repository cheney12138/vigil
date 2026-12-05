/**
 * Driven Port · 多源会话轨迹数据源接口
 */
import type { AgentKind, ToolInvocation, ToolResultEvent, TraceSession, TraceTurn } from "../../../domain/trace.js";
import type { SubagentRun } from "../../../domain/subagent.js";

export interface IngestCursor {
  filePath: string;
  agent: AgentKind;
  fileSize: number;
  mtimeMs: number;
  byteOffset: number;
  lastSyncedAt: number;
}

export interface SourceFileEntry {
  filePath: string;
  agent: AgentKind;
  fileSize: number;
  mtimeMs: number;
}

export interface ResumeContext {
  sessionId?: string;
  nextTurnSeq: number;
  nextInvocationSeq: number;
  cwd?: string;
  projectKey?: string;
  lastModel?: string;
  lastProvider?: string;
}

export interface ParsedTraceBatch {
  session: Partial<TraceSession> & {
    sessionId: string;
    agent: AgentKind;
    filePath: string;
  };
  turns: TraceTurn[];
  invocations: ToolInvocation[];
  /** 跨增量批次闭合的 tool_result（同一批次内的已在 invocations 中配对） */
  pendingResults: Array<ToolResultEvent & { sessionId: string }>;
  /** 可选：独立进程子代理账本（如 Pi subagent-artifacts/*_meta.json） */
  subagentRuns?: SubagentRun[];
  newByteOffset: number;
}

export interface TraceSource {
  readonly agent: AgentKind;
  discoverFiles(lookbackSinceMs?: number): Promise<SourceFileEntry[]>;
  readIncremental(
    entry: SourceFileEntry,
    fromOffset: number,
    resume?: ResumeContext,
  ): Promise<ParsedTraceBatch>;
}
