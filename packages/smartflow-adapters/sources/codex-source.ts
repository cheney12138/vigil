/**
 * Driven Adapter · Codex 会话数据源（~/.codex/sessions/.../rollout.jsonl）
 *
 * 解析：
 * - session_meta (payload.id, payload.cwd, payload.git)
 * - event_msg (user_message / agent_message / token_count)
 * - response_item (function_call / custom_tool_call 与 *_output 按 call_id 配对)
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
  tryParseJsonObj,
  walkJsonlFiles,
} from "./common.js";

export interface CodexSourceOptions {
  sessionsDir?: string;
}

interface CodexTokenUsage {
  input_tokens?: number;
  cached_input_tokens?: number;
  cache_write_input_tokens?: number;
  output_tokens?: number;
  reasoning_output_tokens?: number;
}

function toCodexTokens(u?: CodexTokenUsage): TokenAmount {
  if (!u) return emptyTokenAmount();
  return {
    burn: {
      input: u.input_tokens ?? 0,
      output: u.output_tokens ?? 0,
      ...(u.reasoning_output_tokens != null
        ? { reasoning: u.reasoning_output_tokens }
        : {}),
    },
    cache: {
      read: u.cached_input_tokens ?? 0,
      write: u.cache_write_input_tokens ?? 0,
    },
  };
}

function parseCodexToolOutput(rawOutput: unknown): {
  text: string;
  isError: boolean;
  exitCode?: number;
} {
  let text = "";
  let exitCode: number | undefined;
  let isError = false;

  if (typeof rawOutput === "string") {
    const obj = tryParseJsonObj(rawOutput);
    if (obj) {
      if (typeof obj.output === "string") text = obj.output;
      else text = rawOutput;
      const meta = obj.metadata as Record<string, unknown> | undefined;
      if (typeof meta?.exit_code === "number") exitCode = meta.exit_code;
      if (typeof obj.exit_code === "number") exitCode = obj.exit_code;
      if (obj.is_error === true) isError = true;
    } else {
      text = rawOutput;
    }
  } else if (rawOutput && typeof rawOutput === "object") {
    const obj = rawOutput as Record<string, unknown>;
    text =
      typeof obj.output === "string"
        ? obj.output
        : extractTextContent(obj.content) || JSON.stringify(obj);
    const meta = obj.metadata as Record<string, unknown> | undefined;
    if (typeof meta?.exit_code === "number") exitCode = meta.exit_code;
    if (typeof obj.exit_code === "number") exitCode = obj.exit_code;
    if (obj.is_error === true) isError = true;
  }

  if (exitCode == null && text) {
    const m = /^Exit code:\s*(-?\d+)/im.exec(text) ?? extractExitCodeFromText(text);
    if (typeof m === "number") exitCode = m;
    else if (m && m[1]) exitCode = Number(m[1]);
  }
  if (exitCode != null && exitCode !== 0) {
    isError = true;
  }

  return { text, isError, exitCode };
}

export class CodexTraceSource implements TraceSource {
  readonly agent: AgentKind = "codex";
  private readonly sessionsDir: string;

  constructor(options: CodexSourceOptions = {}) {
    this.sessionsDir = options.sessionsDir ?? join(homedir(), ".codex", "sessions");
  }

  async discoverFiles(lookbackSinceMs?: number): Promise<SourceFileEntry[]> {
    const files = walkJsonlFiles(this.sessionsDir, { lookbackSinceMs });
    return files.map((f) => ({
      filePath: f.filePath,
      agent: "codex",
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

    let rawSessionId = resume?.sessionId?.startsWith("codex:")
      ? resume.sessionId.slice("codex:".length)
      : basename(entry.filePath, ".jsonl");
    let sessionId = resume?.sessionId ?? `codex:${rawSessionId}`;
    let cwd = resume?.cwd;
    let projectKey = resume?.projectKey;
    let gitBranch: string | undefined;
    let title: string | undefined;
    let startedAt: number | undefined;
    let lastActiveAt = 0;

    let turnSeq = resume?.nextTurnSeq ?? 0;
    let invSeq = resume?.nextInvocationSeq ?? 0;
    let currentModel = resume?.lastModel;

    const turns: TraceTurn[] = [];
    const invocations: ToolInvocation[] = [];
    const pendingByCallId = new Map<string, ToolInvocation>();
    const pendingResults: Array<ToolResultEvent & { sessionId: string }> = [];

    let lastAssistantTurn: TraceTurn | null = null;
    // Track seen user messages from event_msg to avoid duplicate response_item:message user turns
    let seenEventUserMsgs = 0;
    let seenEventAgentMsgs = 0;

    const ensureAssistantTurn = (ts: number, byteOffset: number): TraceTurn => {
      if (lastAssistantTurn) return lastAssistantTurn;
      const seq = turnSeq++;
      const t: TraceTurn = {
        turnId: `${sessionId}:a_${seq}`,
        sessionId,
        seq,
        role: "assistant",
        timestamp: ts,
        model: currentModel,
        provider: "openai",
        tokens: emptyTokenAmount(),
        rawByteOffset: byteOffset,
      };
      turns.push(t);
      lastAssistantTurn = t;
      return t;
    };

    for (const { line, byteOffset } of lines) {
      let d: Record<string, unknown>;
      try {
        d = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (!d || typeof d !== "object") continue;

      const ts = parseTimestamp(d.timestamp, entry.mtimeMs);
      if (ts > lastActiveAt) lastActiveAt = ts;

      const type = typeof d.type === "string" ? d.type : "";
      const payload = (d.payload ?? {}) as Record<string, unknown>;

      if (type === "session_meta") {
        const sid =
          typeof payload.id === "string"
            ? payload.id
            : typeof payload.session_id === "string"
              ? payload.session_id
              : undefined;
        if (sid) {
          rawSessionId = sid;
          sessionId = `codex:${rawSessionId}`;
        }
        if (typeof payload.cwd === "string" && payload.cwd) {
          cwd = payload.cwd;
          projectKey = deriveProjectKey(cwd);
        }
        const git = payload.git as Record<string, unknown> | undefined;
        if (typeof git?.branch === "string") gitBranch = git.branch;
        if (typeof payload.model === "string") currentModel = payload.model;
        startedAt = parseTimestamp(payload.timestamp, ts);
        continue;
      }

      if (type === "turn_context") {
        if (typeof payload.model === "string") currentModel = payload.model;
        if (!cwd && typeof payload.cwd === "string") {
          cwd = payload.cwd;
          projectKey = deriveProjectKey(cwd);
        }
        continue;
      }

      if (type === "event_msg") {
        const pType = typeof payload.type === "string" ? payload.type : "";
        if (pType === "user_message") {
          const text = typeof payload.message === "string" ? payload.message : "";
          const cleaned = text.replace(/\s+/g, " ").trim();
          if (!cleaned || cleaned.startsWith("<")) continue;
          seenEventUserMsgs++;
          lastAssistantTurn = null;
          if (!title && !cleaned.startsWith("/") && cleaned.length >= 4) {
            title = capString(cleaned.replace(/\*\*/g, "").replace(/`/g, ""), 80);
          }
          const seq = turnSeq++;
          turns.push({
            turnId: `${sessionId}:u_${seq}`,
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

        if (pType === "agent_message") {
          const text = typeof payload.message === "string" ? payload.message : "";
          seenEventAgentMsgs++;
          const seq = turnSeq++;
          const t: TraceTurn = {
            turnId: `${sessionId}:a_${seq}`,
            sessionId,
            seq,
            role: "assistant",
            timestamp: ts,
            model: currentModel,
            provider: "openai",
            textContent: text || undefined,
            tokens: emptyTokenAmount(),
            rawByteOffset: byteOffset,
          };
          turns.push(t);
          lastAssistantTurn = t;
          continue;
        }

        if (pType === "token_count") {
          const info = payload.info as Record<string, unknown> | undefined;
          const lastUsage = info?.last_token_usage as CodexTokenUsage | undefined;
          if (lastUsage) {
            const tok = toCodexTokens(lastUsage);
            if (
              lastAssistantTurn &&
              lastAssistantTurn.tokens.burn.input === 0 &&
              lastAssistantTurn.tokens.burn.output === 0
            ) {
              lastAssistantTurn.tokens = tok;
            } else {
              const seq = turnSeq++;
              turns.push({
                turnId: `${sessionId}:usage_${seq}`,
                sessionId,
                seq,
                role: "usage",
                timestamp: ts,
                model: currentModel,
                provider: "openai",
                tokens: tok,
                rawByteOffset: byteOffset,
              });
            }
          }
          continue;
        }
        continue;
      }

      if (type === "response_item") {
        const pType = typeof payload.type === "string" ? payload.type : "";
        if (pType === "message") {
          const role = typeof payload.role === "string" ? payload.role : "";
          if (role === "developer" || role === "system") continue;
          const text = extractTextContent(payload.content);
          const cleaned = text.replace(/\s+/g, " ").trim();
          if (!cleaned || cleaned.startsWith("<")) continue;
          if (role === "user" && seenEventUserMsgs === 0) {
            lastAssistantTurn = null;
            if (!title && cleaned.length >= 4) {
              title = capString(cleaned, 80);
            }
            const seq = turnSeq++;
            turns.push({
              turnId: `${sessionId}:u_${seq}`,
              sessionId,
              seq,
              role: "user",
              timestamp: ts,
              textContent: text,
              tokens: emptyTokenAmount(),
              rawByteOffset: byteOffset,
            });
          } else if (role === "assistant" && seenEventAgentMsgs === 0) {
            const seq = turnSeq++;
            const t: TraceTurn = {
              turnId: `${sessionId}:a_${seq}`,
              sessionId,
              seq,
              role: "assistant",
              timestamp: ts,
              model: currentModel,
              provider: "openai",
              textContent: text,
              tokens: emptyTokenAmount(),
              rawByteOffset: byteOffset,
            };
            turns.push(t);
            lastAssistantTurn = t;
          }
          continue;
        }

        if (pType === "function_call" || pType === "custom_tool_call") {
          const turn = ensureAssistantTurn(ts, byteOffset);
          const callId = String(payload.call_id ?? `call_${invSeq}`);
          const rawName = String(payload.name ?? "unknown");
          const rawArgs = payload.arguments ?? payload.input;
          const inv = buildToolInvocation({
            sessionId,
            turnId: turn.turnId,
            toolCallId: callId,
            seq: invSeq++,
            timestamp: ts,
            rawToolName: rawName,
            args: rawArgs,
          });
          invocations.push(inv);
          pendingByCallId.set(callId, inv);
          continue;
        }

        if (pType === "function_call_output" || pType === "custom_tool_call_output") {
          const callId = String(payload.call_id ?? "");
          if (!callId) continue;
          const parsed = parseCodexToolOutput(payload.output);
          const pending = pendingByCallId.get(callId);
          if (pending) {
            closeToolInvocation(pending, {
              timestamp: ts,
              isError: parsed.isError,
              exitCode: parsed.exitCode,
              errorText: parsed.isError ? parsed.text : undefined,
            });
            pendingByCallId.delete(callId);
          } else {
            pendingResults.push({
              sessionId,
              toolCallId: callId,
              timestamp: ts,
              isError: parsed.isError,
              exitCode: parsed.exitCode,
              errorSnippet: parsed.isError
                ? capString(parsed.text.trim(), 1024)
                : undefined,
            });
          }
          continue;
        }
      }
    }

    return {
      session: {
        sessionId,
        agent: "codex",
        filePath: entry.filePath,
        cwd,
        projectKey,
        gitBranch,
        title,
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
