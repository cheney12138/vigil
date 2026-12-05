/**
 * Driven Adapter · Claude Code 会话数据源（~/.claude/projects/.../session.jsonl）
 *
 * 强制噪音过滤：
 * - 跳过 *-claude-mem-observer-sessions 目录
 * - 跳过 isSidechain === true
 * - 跳过 api-request-blob / api-request-shape / api-request / queue-operation / atis-latch / cost-state / last-prompt
 * - 按 tool_use_id 配对 tool_use 与 tool_result（含 is_error）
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

export interface ClaudeSourceOptions {
  projectsDir?: string;
}

const NOISE_TYPES = new Set([
  "api-request-blob",
  "api-request-shape",
  "api-request",
  "queue-operation",
  "atis-latch",
  "cost-state",
  "last-prompt",
  "progress",
  "file-history-snapshot",
]);

interface ClaudeUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

function toClaudeTokens(u?: ClaudeUsage): TokenAmount {
  if (!u) return emptyTokenAmount();
  return {
    burn: {
      input: u.input_tokens ?? 0,
      output: u.output_tokens ?? 0,
    },
    cache: {
      read: u.cache_read_input_tokens ?? 0,
      write: u.cache_creation_input_tokens ?? 0,
    },
  };
}

const CLAUDE_SUBAGENT_RE = /[\\/]subagents[\\/](agent-[^\\/]+)\.jsonl$/i;
const CLAUDE_SUBAGENT_PARENT_RE =
  /[\\/]([^\\/]+)[\\/]subagents[\\/](agent-[^\\/]+)\.jsonl$/i;

export class ClaudeTraceSource implements TraceSource {
  readonly agent: AgentKind = "claude";
  private readonly projectsDir: string;

  constructor(options: ClaudeSourceOptions = {}) {
    this.projectsDir = options.projectsDir ?? join(homedir(), ".claude", "projects");
  }

  async discoverFiles(lookbackSinceMs?: number): Promise<SourceFileEntry[]> {
    const files = walkJsonlFiles(this.projectsDir, {
      lookbackSinceMs,
      excludePathPattern: /claude-mem-observer-sessions|[\\/]tool-results(?:[\\/]|$)/,
    });
    return files.map((f) => ({
      filePath: f.filePath,
      agent: "claude",
      fileSize: f.fileSize,
      mtimeMs: f.mtimeMs,
    }));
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

    const isSubagentFile = CLAUDE_SUBAGENT_RE.test(entry.filePath);
    const fileStem = basename(entry.filePath, ".jsonl");
    const parentMatch = CLAUDE_SUBAGENT_PARENT_RE.exec(entry.filePath);
    const subagentParentFromPath = parentMatch?.[1];

    let rawSessionId = resume?.sessionId?.startsWith("claude:")
      ? resume.sessionId.slice("claude:".length)
      : isSubagentFile && subagentParentFromPath
        ? `${subagentParentFromPath}:${fileStem}`
        : fileStem;
    let sessionId = resume?.sessionId ?? `claude:${rawSessionId}`;
    let cwd = resume?.cwd;
    let projectKey = resume?.projectKey;
    let gitBranch: string | undefined;
    let title: string | undefined;
    let rawParentId = subagentParentFromPath;
    let subagentType: string | undefined = isSubagentFile ? "subagent" : undefined;
    let startedAt: number | undefined;
    let lastActiveAt = 0;

    let turnSeq = resume?.nextTurnSeq ?? 0;
    let invSeq = resume?.nextInvocationSeq ?? 0;

    const turns: TraceTurn[] = [];
    const invocations: ToolInvocation[] = [];
    const pendingByCallId = new Map<string, ToolInvocation>();
    const pendingResults: Array<ToolResultEvent & { sessionId: string }> = [];

    for (const { line, byteOffset } of lines) {
      let d: Record<string, unknown>;
      try {
        d = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (!d || typeof d !== "object") continue;

      if (!isSubagentFile && d.isSidechain === true) continue;

      // Capture cwd/gitBranch/sessionId metadata even from attachment lines before filtering noise
      if (
        typeof d.sessionId === "string" &&
        d.sessionId &&
        !resume?.sessionId &&
        turns.length === 0 &&
        invocations.length === 0
      ) {
        if (isSubagentFile && !rawParentId && !d.sessionId.endsWith(`:${fileStem}`)) {
          rawParentId = d.sessionId;
        }
        rawSessionId = isSubagentFile
          ? d.sessionId.endsWith(`:${fileStem}`)
            ? d.sessionId
            : `${d.sessionId}:${fileStem}`
          : d.sessionId;
        sessionId = `claude:${rawSessionId}`;
      }
      if (typeof d.parentSessionId === "string" && d.parentSessionId.trim()) {
        rawParentId = d.parentSessionId.trim();
      }
      const explicitSubagentType =
        typeof d.agentType === "string"
          ? d.agentType
          : typeof d.subagentType === "string"
            ? d.subagentType
            : typeof d.subagent_type === "string"
              ? d.subagent_type
              : undefined;
      if (explicitSubagentType && explicitSubagentType.trim()) {
        subagentType = explicitSubagentType.trim();
      }
      if (typeof d.cwd === "string" && d.cwd && !cwd) {
        cwd = d.cwd;
        projectKey = deriveProjectKey(cwd);
      }
      if (typeof d.gitBranch === "string" && d.gitBranch && !gitBranch) {
        gitBranch = d.gitBranch;
      }

      const type = typeof d.type === "string" ? d.type : "";
      if (type === "attachment") {
        const att = d.attachment as Record<string, unknown> | undefined;
        const snap = att?.snapshot as Record<string, unknown> | undefined;
        if (!cwd && typeof snap?.workingDirectory === "string") {
          cwd = snap.workingDirectory;
          projectKey = deriveProjectKey(cwd);
        }
        continue;
      }

      if (NOISE_TYPES.has(type)) continue;
      if (type === "system" && d.subtype !== "compact_boundary") continue;

      const ts = parseTimestamp(d.timestamp, entry.mtimeMs);
      if (startedAt == null) startedAt = ts;
      if (ts > lastActiveAt) lastActiveAt = ts;

      if (type === "system" && d.subtype === "compact_boundary") {
        const compactMeta =
          d.compactMetadata &&
          typeof d.compactMetadata === "object" &&
          !Array.isArray(d.compactMetadata)
            ? (d.compactMetadata as Record<string, unknown>)
            : undefined;
        const preTokens =
          typeof compactMeta?.preTokens === "number"
            ? compactMeta.preTokens
            : typeof d.preTokens === "number"
              ? d.preTokens
              : undefined;
        const rawSummary =
          typeof d.content === "string" && d.content.trim()
            ? d.content.trim()
            : typeof d.summary === "string" && d.summary.trim()
              ? d.summary.trim()
              : "Conversation compacted";
        const textContent =
          preTokens != null ? `${rawSummary} (preTokens=${preTokens})` : rawSummary;
        const seq = turnSeq++;
        turns.push({
          turnId: `${sessionId}:${String(d.uuid ?? `c_${seq}`)}`,
          sessionId,
          seq,
          role: "compaction",
          timestamp: ts,
          textContent: capString(textContent, 512),
          tokens: emptyTokenAmount(),
          rawByteOffset: byteOffset,
        });
        continue;
      }

      const msg = (d.message ?? {}) as Record<string, unknown>;

      if (type === "user") {
        const content = msg.content;
        // 1. Handle tool_result blocks
        if (Array.isArray(content)) {
          for (const block of content) {
            if (
              block &&
              typeof block === "object" &&
              (block as Record<string, unknown>).type === "tool_result"
            ) {
              const b = block as Record<string, unknown>;
              const callId = String(b.tool_use_id ?? "");
              if (!callId) continue;
              const isError = Boolean(b.is_error);
              const resText = extractTextContent(b.content);
              const rawForBytes =
                resText ||
                (typeof b.content === "string"
                  ? b.content
                  : Array.isArray(b.content) && b.content.length > 0
                    ? JSON.stringify(b.content)
                    : b.content && typeof b.content === "object"
                      ? JSON.stringify(b.content)
                      : "");
              const resultBytes = Buffer.byteLength(rawForBytes, "utf8");
              const exitCode = extractExitCodeFromText(resText);

              const pending = pendingByCallId.get(callId);
              if (pending) {
                closeToolInvocation(pending, {
                  timestamp: ts,
                  isError,
                  exitCode,
                  errorText: isError ? resText : undefined,
                  resultBytes,
                });
                pendingByCallId.delete(callId);
              } else {
                pendingResults.push({
                  sessionId,
                  toolCallId: callId,
                  timestamp: ts,
                  isError,
                  exitCode,
                  errorSnippet: isError ? capString(resText.trim(), 1024) : undefined,
                  resultBytes,
                });
              }
            }
          }
        }

        // 2. Handle genuine user text
        const text = extractTextContent(content);
        const cleaned = text.replace(/\s+/g, " ").trim();
        if (cleaned && !cleaned.startsWith("<")) {
          if (!title && !cleaned.startsWith("/") && cleaned.length >= 4) {
            title = capString(cleaned.replace(/\*\*/g, "").replace(/`/g, ""), 80);
          }
          const seq = turnSeq++;
          const turnId = `${sessionId}:${String(d.uuid ?? `u_${seq}`)}`;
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
        }
        continue;
      }

      if (type === "assistant") {
        const model = typeof msg.model === "string" ? msg.model : undefined;
        const content = msg.content;
        const text = extractTextContent(content);
        const hasToolUse =
          Array.isArray(content) &&
          content.some(
            (b) =>
              b &&
              typeof b === "object" &&
              (b as Record<string, unknown>).type === "tool_use",
          );
        const usage = msg.usage as ClaudeUsage | undefined;
        const tokens = toClaudeTokens(usage);

        // Skip empty synthetic placeholder turns
        if (
          model === "<synthetic>" &&
          !text &&
          !hasToolUse &&
          tokens.burn.input === 0 &&
          tokens.burn.output === 0
        ) {
          continue;
        }

        const seq = turnSeq++;
        const turnId = `${sessionId}:${String(d.uuid ?? `a_${seq}`)}`;
        turns.push({
          turnId,
          sessionId,
          seq,
          role: "assistant",
          timestamp: ts,
          model,
          provider: "anthropic",
          textContent: text || undefined,
          stopReason:
            typeof msg.stop_reason === "string" ? msg.stop_reason : undefined,
          tokens,
          rawByteOffset: byteOffset,
        });

        if (Array.isArray(content)) {
          for (const block of content) {
            if (
              block &&
              typeof block === "object" &&
              (block as Record<string, unknown>).type === "tool_use"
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
                args: b.input,
              });
              invocations.push(inv);
              pendingByCallId.set(callId, inv);
            }
          }
        }
      }
    }

    const parentSessionId = rawParentId
      ? rawParentId.startsWith("claude:")
        ? rawParentId
        : `claude:${rawParentId}`
      : undefined;
    const resolvedSubagentType =
      subagentType ?? (parentSessionId ? "subagent" : undefined);

    return {
      session: {
        sessionId,
        agent: "claude",
        filePath: entry.filePath,
        cwd,
        projectKey,
        gitBranch,
        title,
        parentSessionId,
        subagentType: resolvedSubagentType,
        startedAt: startedAt ?? (lastActiveAt || entry.mtimeMs),
        lastActiveAt: lastActiveAt || entry.mtimeMs,
      },
      turns,
      invocations,
      pendingResults,
      newByteOffset,
    };
  }
}
