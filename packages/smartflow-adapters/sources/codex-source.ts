/**
 * Driven Adapter · Codex 会话数据源（~/.codex/sessions/.../rollout.jsonl）
 *
 * 解析：
 * - session_meta (payload.id, payload.cwd, payload.git)
 * - event_msg (user_message / agent_message / token_count)
 * - response_item (function_call / custom_tool_call 与 *_output 按 call_id 配对)
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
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
  codexRoot?: string;
}

interface CodexTokenUsage {
  input_tokens?: number;
  cached_input_tokens?: number;
  cache_write_input_tokens?: number;
  output_tokens?: number;
  reasoning_output_tokens?: number;
}

function nonEmptyCodexStr(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const trimmed = v.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function toFiniteNonNeg(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0;
}

function toCodexTokens(u?: CodexTokenUsage): TokenAmount {
  if (!u) return emptyTokenAmount();
  const rawInput = toFiniteNonNeg(u.input_tokens);
  const cachedInput = toFiniteNonNeg(u.cached_input_tokens);
  return {
    burn: {
      input: Math.max(0, rawInput - cachedInput),
      output: toFiniteNonNeg(u.output_tokens),
      ...(u.reasoning_output_tokens != null
        ? { reasoning: toFiniteNonNeg(u.reasoning_output_tokens) }
        : {}),
    },
    cache: {
      read: cachedInput,
      write: toFiniteNonNeg(u.cache_write_input_tokens),
    },
  };
}

function extractCodexSubagentMeta(payload: Record<string, unknown>): {
  parentThreadId?: string;
  subagentType?: string;
} {
  const sourceObj =
    payload.source && typeof payload.source === "object" && !Array.isArray(payload.source)
      ? (payload.source as Record<string, unknown>)
      : undefined;
  const subagentRaw = sourceObj?.subagent;
  const subagentObj =
    subagentRaw && typeof subagentRaw === "object" && !Array.isArray(subagentRaw)
      ? (subagentRaw as Record<string, unknown>)
      : undefined;
  const threadSpawn =
    subagentObj?.thread_spawn &&
    typeof subagentObj.thread_spawn === "object" &&
    !Array.isArray(subagentObj.thread_spawn)
      ? (subagentObj.thread_spawn as Record<string, unknown>)
      : undefined;

  const parentThreadId =
    nonEmptyCodexStr(threadSpawn?.parent_thread_id) ??
    nonEmptyCodexStr(subagentObj?.parent_thread_id) ??
    nonEmptyCodexStr(sourceObj?.parent_thread_id) ??
    nonEmptyCodexStr(payload.parent_thread_id) ??
    nonEmptyCodexStr(payload.parentThreadId) ??
    nonEmptyCodexStr(payload.parent_session_id);

  const subagentType =
    nonEmptyCodexStr(threadSpawn?.subagent_type) ??
    nonEmptyCodexStr(threadSpawn?.agent_role) ??
    nonEmptyCodexStr(threadSpawn?.nickname) ??
    nonEmptyCodexStr(subagentObj?.subagent_type) ??
    nonEmptyCodexStr(subagentObj?.agent_role) ??
    nonEmptyCodexStr(subagentObj?.nickname) ??
    nonEmptyCodexStr(payload.subagent_type) ??
    nonEmptyCodexStr(payload.agent_role) ??
    nonEmptyCodexStr(payload.agent_nickname) ??
    (typeof subagentRaw === "string" ? nonEmptyCodexStr(subagentRaw) : undefined);

  return {
    parentThreadId,
    subagentType: subagentType ?? (parentThreadId ? "subagent" : undefined),
  };
}

function resolveLatestCodexStateDb(codexRoot: string): string | undefined {
  if (!existsSync(codexRoot)) return undefined;
  let entries: string[];
  try {
    entries = readdirSync(codexRoot);
  } catch {
    return undefined;
  }
  const candidates: Array<{ filePath: string; version: number; mtimeMs: number }> = [];
  for (const name of entries) {
    if (!/^state_.*\.sqlite$/u.test(name)) continue;
    const fullPath = join(codexRoot, name);
    try {
      const st = statSync(fullPath);
      if (!st.isFile()) continue;
      const m = /^state_(\d+)\.sqlite$/u.exec(name);
      const version = m?.[1] ? Number(m[1]) : -1;
      candidates.push({
        filePath: fullPath,
        version: Number.isFinite(version) ? version : -1,
        mtimeMs: st.mtimeMs,
      });
    } catch {
      // ignore unreadable files
    }
  }
  if (candidates.length === 0) return undefined;
  candidates.sort((a, b) =>
    a.version !== b.version ? b.version - a.version : b.mtimeMs - a.mtimeMs,
  );
  return candidates[0]?.filePath;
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
  private readonly codexRoot: string;
  private spawnEdgesCache: Map<string, string> | null = null;

  constructor(options: CodexSourceOptions = {}) {
    this.sessionsDir = options.sessionsDir ?? join(homedir(), ".codex", "sessions");
    this.codexRoot =
      options.codexRoot ??
      (options.sessionsDir ? dirname(options.sessionsDir) : join(homedir(), ".codex"));
  }

  private loadThreadSpawnEdges(): Map<string, string> {
    if (this.spawnEdgesCache) return this.spawnEdgesCache;
    const edges = new Map<string, string>();
    const dbPath = resolveLatestCodexStateDb(this.codexRoot);
    if (!dbPath) {
      this.spawnEdgesCache = edges;
      return edges;
    }
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      const rows = db
        .prepare(`SELECT child_thread_id, parent_thread_id FROM thread_spawn_edges`)
        .all() as Array<Record<string, unknown>>;
      for (const row of rows) {
        const child = nonEmptyCodexStr(row.child_thread_id);
        const parent = nonEmptyCodexStr(row.parent_thread_id);
        if (child && parent) {
          edges.set(child, parent);
        }
      }
    } catch {
      // fail-open: ignore missing table, locked db, or schema drift
    } finally {
      try {
        db?.close();
      } catch {
        // ignore close failure
      }
    }
    this.spawnEdgesCache = edges;
    return edges;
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
    let parentSessionId: string | undefined;
    let subagentType: string | undefined;
    let startedAt: number | undefined;
    let lastActiveAt = 0;

    let turnSeq = resume?.nextTurnSeq ?? 0;
    let invSeq = resume?.nextInvocationSeq ?? 0;
    let currentModel = resume?.lastModel;
    let prevTotalUsage: CodexTokenUsage | undefined;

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
        const subMeta = extractCodexSubagentMeta(payload);
        if (subMeta.parentThreadId) {
          parentSessionId = subMeta.parentThreadId.startsWith("codex:")
            ? subMeta.parentThreadId
            : `codex:${subMeta.parentThreadId}`;
        }
        if (subMeta.subagentType) {
          subagentType = subMeta.subagentType;
        }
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
          const totalUsage = info?.total_token_usage as CodexTokenUsage | undefined;
          let tok: TokenAmount | undefined;

          if (lastUsage) {
            tok = toCodexTokens(lastUsage);
            if (totalUsage) {
              prevTotalUsage = totalUsage;
            }
          } else if (totalUsage) {
            const delta: CodexTokenUsage = {
              input_tokens: Math.max(
                0,
                toFiniteNonNeg(totalUsage.input_tokens) -
                  toFiniteNonNeg(prevTotalUsage?.input_tokens),
              ),
              cached_input_tokens: Math.max(
                0,
                toFiniteNonNeg(totalUsage.cached_input_tokens) -
                  toFiniteNonNeg(prevTotalUsage?.cached_input_tokens),
              ),
              cache_write_input_tokens: Math.max(
                0,
                toFiniteNonNeg(totalUsage.cache_write_input_tokens) -
                  toFiniteNonNeg(prevTotalUsage?.cache_write_input_tokens),
              ),
              output_tokens: Math.max(
                0,
                toFiniteNonNeg(totalUsage.output_tokens) -
                  toFiniteNonNeg(prevTotalUsage?.output_tokens),
              ),
              ...(totalUsage.reasoning_output_tokens != null
                ? {
                    reasoning_output_tokens: Math.max(
                      0,
                      toFiniteNonNeg(totalUsage.reasoning_output_tokens) -
                        toFiniteNonNeg(prevTotalUsage?.reasoning_output_tokens),
                    ),
                  }
                : {}),
            };
            prevTotalUsage = totalUsage;
            tok = toCodexTokens(delta);
          }

          if (tok) {
            const hasNonZero =
              tok.burn.input > 0 ||
              tok.burn.output > 0 ||
              tok.cache.read > 0 ||
              tok.cache.write > 0;
            if (
              lastAssistantTurn &&
              lastAssistantTurn.tokens.burn.input === 0 &&
              lastAssistantTurn.tokens.burn.output === 0 &&
              lastAssistantTurn.tokens.cache.read === 0 &&
              lastAssistantTurn.tokens.cache.write === 0
            ) {
              lastAssistantTurn.tokens = tok;
            } else if (hasNonZero) {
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
          const resultBytes = Buffer.byteLength(parsed.text, "utf8");
          const pending = pendingByCallId.get(callId);
          if (pending) {
            closeToolInvocation(pending, {
              timestamp: ts,
              isError: parsed.isError,
              exitCode: parsed.exitCode,
              errorText: parsed.isError ? parsed.text : undefined,
              resultBytes,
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
              resultBytes,
            });
          }
          continue;
        }
      }
    }

    if (!parentSessionId) {
      const edgeParent = this.loadThreadSpawnEdges().get(rawSessionId);
      if (edgeParent) {
        parentSessionId = edgeParent.startsWith("codex:")
          ? edgeParent
          : `codex:${edgeParent}`;
        subagentType = subagentType ?? "subagent";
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
        parentSessionId,
        subagentType,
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
