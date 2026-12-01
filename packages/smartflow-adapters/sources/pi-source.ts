/**
 * Driven Adapter · Pi / Multica 会话数据源
 *
 * 相比 pi-usage-ext 的 3 处定点改造：
 * 1. 保留 role === "user"（不再被 usage == null 拦截）
 * 2. 按 toolCallId 配对 assistant.toolCall 与 toolResult（保留 isError、报错片段、耗时）
 * 3. 取消 bash 命令 80 字符截断（完整保留至 8KB）
 */
import { homedir } from "node:os";
import { basename, join } from "node:path";
import {
  emptyTokenAmount,
  type AgentKind,
  type ParsedTraceBatch,
  type ResumeContext,
  type SourceFileEntry,
  type TokenAmount,
  type ToolInvocation,
  type ToolResultEvent,
  type TraceSource,
  type TraceTurn,
} from "@smartflow/core";
import {
  buildToolInvocation,
  capString,
  closeToolInvocation,
  deriveProjectKey,
  extractExitCodeFromText,
  extractTextContent,
  parseTimestamp,
  readLinesIncremental,
  walkJsonlFiles,
} from "./common.js";

export interface PiSourceOptions {
  sessionsDirs?: string[];
}

interface PiRawEntry {
  type?: string;
  id?: string;
  timestamp?: string;
  cwd?: string;
  parentSession?: string;
  name?: string;
  kind?: string;
  provider?: string;
  modelId?: string;
  summary?: string;
  usage?: PiRawUsage;
  message?: {
    role?: string;
    model?: string;
    provider?: string;
    stopReason?: string;
    toolCallId?: string;
    toolName?: string;
    isError?: boolean;
    details?: Record<string, unknown>;
    usage?: PiRawUsage;
    content?: unknown;
  };
}

interface PiRawUsage {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  reasoning?: number;
  cost?: { total?: number };
}

function toTokens(u?: PiRawUsage): TokenAmount {
  if (!u) return emptyTokenAmount();
  return {
    burn: {
      input: u.input ?? 0,
      output: u.output ?? 0,
      ...(u.reasoning != null ? { reasoning: u.reasoning } : {}),
    },
    cache: {
      read: u.cacheRead ?? 0,
      write: u.cacheWrite ?? 0,
    },
  };
}

export class PiTraceSource implements TraceSource {
  readonly agent: AgentKind = "pi";
  private readonly dirs: string[];

  constructor(options: PiSourceOptions = {}) {
    const home = homedir();
    this.dirs = options.sessionsDirs ?? [
      join(home, ".pi", "agent", "sessions"),
      join(home, ".multica", "pi-sessions"),
    ];
  }

  async discoverFiles(lookbackSinceMs?: number): Promise<SourceFileEntry[]> {
    const results: SourceFileEntry[] = [];
    for (const dir of this.dirs) {
      const agent: AgentKind = dir.includes(".multica") ? "multica" : "pi";
      const files = walkJsonlFiles(dir, {
        lookbackSinceMs,
        excludePathPattern: /subagent-artifacts/,
      });
      for (const f of files) {
        results.push({
          filePath: f.filePath,
          agent,
          fileSize: f.fileSize,
          mtimeMs: f.mtimeMs,
        });
      }
    }
    return results.sort((a, b) => b.mtimeMs - a.mtimeMs);
  }

  async readIncremental(
    entry: SourceFileEntry,
    fromOffset: number,
    resume?: ResumeContext,
  ): Promise<ParsedTraceBatch> {
    const { lines, newByteOffset } = readLinesIncremental(
      entry.filePath,
      fromOffset,
      entry.fileSize,
    );

    const agent: AgentKind =
      entry.agent === "multica" || entry.filePath.includes(".multica")
        ? "multica"
        : "pi";

    let rawSessionId = resume?.sessionId?.startsWith(`${agent}:`)
      ? resume.sessionId.slice(agent.length + 1)
      : basename(entry.filePath, ".jsonl");
    let sessionId = resume?.sessionId ?? `${agent}:${rawSessionId}`;

    let cwd = resume?.cwd;
    let projectKey = resume?.projectKey;
    let title: string | undefined;
    let startedAt: number | undefined;
    let hasParentSession = false;
    let lastActiveAt = 0;
    let costUsdSum = 0;
    let hasCost = false;

    let turnSeq = resume?.nextTurnSeq ?? 0;
    let invSeq = resume?.nextInvocationSeq ?? 0;
    let currentModel = resume?.lastModel;
    let currentProvider = resume?.lastProvider;

    const turns: TraceTurn[] = [];
    const invocations: ToolInvocation[] = [];
    const pendingByCallId = new Map<string, ToolInvocation>();
    const pendingResults: Array<ToolResultEvent & { sessionId: string }> = [];

    for (const { line, byteOffset } of lines) {
      let d: PiRawEntry;
      try {
        d = JSON.parse(line) as PiRawEntry;
      } catch {
        continue;
      }
      if (!d || typeof d !== "object") continue;

      const ts = parseTimestamp(d.timestamp, entry.mtimeMs);
      if (ts > lastActiveAt) lastActiveAt = ts;

      if (d.type === "session") {
        if (typeof d.id === "string" && d.id) {
          rawSessionId = d.id;
          sessionId = `${agent}:${rawSessionId}`;
        }
        if (typeof d.cwd === "string" && d.cwd) {
          cwd = d.cwd;
          projectKey = deriveProjectKey(cwd);
        }
        if (typeof d.parentSession === "string" && d.parentSession) {
          hasParentSession = true;
        }
        startedAt = ts;
        continue;
      }

      if (d.type === "session_info" && typeof d.name === "string" && d.name.trim()) {
        title = d.name.trim();
        continue;
      }

      if (d.type === "model_change") {
        if (typeof d.modelId === "string") currentModel = d.modelId;
        if (typeof d.provider === "string") currentProvider = d.provider;
        continue;
      }

      // Forked sessions copy parent history with timestamps earlier than the child's session header;
      // skip pre-fork inherited entries to avoid N-way duplication in stats, search, and mining.
      if (hasParentSession && startedAt != null && ts < startedAt) {
        continue;
      }

      if (d.type === "message" && d.message) {
        const m = d.message;
        if (m.role === "user") {
          const text = extractTextContent(m.content);
          const cleaned = text.replace(/\s+/g, " ").trim();
          if (!cleaned || cleaned.startsWith("<")) continue;

          if (!title && !cleaned.startsWith("/") && !/^you (are|'re|\u2019re)\b/i.test(cleaned) && cleaned.length >= 4) {
            title = capString(cleaned.replace(/\*\*/g, "").replace(/`/g, ""), 80);
          }

          const seq = turnSeq++;
          const turnId = `${sessionId}:${d.id ?? `u_${seq}`}`;
          turns.push({
            turnId,
            sessionId,
            seq,
            role: "user",
            timestamp: ts,
            textContent: text,
            tokens: emptyTokenAmount(),
            rawByteOffset: byteOffset,
          });
          continue;
        }

        if (m.role === "assistant") {
          const seq = turnSeq++;
          const turnId = `${sessionId}:${d.id ?? `a_${seq}`}`;
          const text = extractTextContent(m.content);
          const model = m.model ?? currentModel;
          const provider = m.provider ?? currentProvider;
          const tokens = toTokens(m.usage);
          if (typeof m.usage?.cost?.total === "number") {
            costUsdSum += m.usage.cost.total;
            hasCost = true;
          }

          turns.push({
            turnId,
            sessionId,
            seq,
            role: "assistant",
            timestamp: ts,
            model,
            provider,
            textContent: text || undefined,
            stopReason: m.stopReason,
            tokens,
            rawByteOffset: byteOffset,
          });

          if (Array.isArray(m.content)) {
            for (const block of m.content) {
              if (
                block &&
                typeof block === "object" &&
                (block as Record<string, unknown>).type === "toolCall"
              ) {
                const b = block as Record<string, unknown>;
                const callId = String(b.id ?? `call_${invSeq}`);
                const inv = buildToolInvocation({
                  sessionId,
                  turnId,
                  toolCallId: callId,
                  seq: invSeq++,
                  timestamp: ts,
                  rawToolName: String(b.name ?? "unknown"),
                  args: b.arguments,
                });
                invocations.push(inv);
                pendingByCallId.set(callId, inv);
              }
            }
          }
          continue;
        }

        if (m.role === "toolResult") {
          const callId = String(m.toolCallId ?? "");
          if (!callId) continue;
          const isError = Boolean(m.isError);
          const text = extractTextContent(m.content);
          const detailsExit =
            typeof m.details?.exitCode === "number"
              ? m.details.exitCode
              : extractExitCodeFromText(text);
          const durationMs =
            typeof m.details?.durationMs === "number"
              ? m.details.durationMs
              : undefined;

          const pending = pendingByCallId.get(callId);
          if (pending) {
            closeToolInvocation(pending, {
              timestamp: ts,
              isError,
              exitCode: detailsExit,
              errorText: isError ? text : undefined,
              durationMs,
            });
            pendingByCallId.delete(callId);
          } else {
            pendingResults.push({
              sessionId,
              toolCallId: callId,
              timestamp: ts,
              isError,
              exitCode: detailsExit,
              errorSnippet: isError ? capString(text.trim(), 1024) : undefined,
              durationMs,
            });
          }
          continue;
        }
      }

      if (d.type === "usage" || d.type === "compaction") {
        const seq = turnSeq++;
        const turnId = `${sessionId}:${d.id ?? `${d.type}_${seq}`}`;
        const tokens = toTokens(d.usage);
        if (typeof d.usage?.cost?.total === "number") {
          costUsdSum += d.usage.cost.total;
          hasCost = true;
        }
        turns.push({
          turnId,
          sessionId,
          seq,
          role: d.type === "usage" ? "usage" : "compaction",
          timestamp: ts,
          textContent: typeof d.summary === "string" ? d.summary : undefined,
          tokens,
          rawByteOffset: byteOffset,
        });
      }
    }

    return {
      session: {
        sessionId,
        agent,
        filePath: entry.filePath,
        cwd,
        projectKey,
        title,
        startedAt: startedAt ?? (lastActiveAt || entry.mtimeMs),
        lastActiveAt: lastActiveAt || entry.mtimeMs,
        costUsd: hasCost ? costUsdSum : undefined,
      },
      turns,
      invocations,
      pendingResults,
      newByteOffset,
    };
  }
}
