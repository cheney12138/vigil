/**
 * Driven Adapter · WorkBuddy 会话数据源（~/.workbuddy/projects/.../session.jsonl）
 *
 * 支持：
 * - 顶层主会话（<rootDir>/<proj>/<sessionId>.jsonl）与子代理会话（.../subagents/agent-*.jsonl）
 * - 跳过 tool-results/ 目录与 *.file-rollback.ndjson 文件
 * - 兼容 Claude JSONL（user / assistant / attachment + tool_use / tool_result）
 *   以及 WorkBuddy 原生 JSONL（session-meta / message / function_call / function_call_result）
 * - 缺失 cwd 时可选读取 <workbuddyRoot>/workbuddy.db（readOnly + PRAGMA busy_timeout = 3000）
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
} from "./common.js";

export interface WorkBuddySourceOptions {
  rootDir?: string;
  workbuddyRoot?: string;
}

const MAX_WALK_DEPTH = 4;
const WORKBUDDY_SUBAGENT_RE = /[\\/]subagents[\\/](agent-[^\\/]+)\.jsonl$/i;
const WORKBUDDY_SUBAGENT_PARENT_RE =
  /[\\/]([^\\/]+)[\\/]subagents[\\/](agent-[^\\/]+)\.jsonl$/i;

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
  "system",
  "ai-title",
  "reasoning",
]);

const USER_QUERY_TAG_RE = /<user_query(?:\s[^>]*)?>([\s\S]*?)<\/user_query>/i;
const SYNTHETIC_XML_TAGS: readonly RegExp[] = [
  /<system-reminder(?:\s[^>]*)?>[\s\S]*?<\/system-reminder>/gi,
  /<local-command-[a-z0-9_-]*(?:\s[^>]*)?>[\s\S]*?<\/local-command-[a-z0-9_-]*>/gi,
  /<task-notification(?:\s[^>]*)?>[\s\S]*?<\/task-notification>/gi,
];

interface WorkBuddyUsage {
  input_tokens?: number;
  prompt_tokens?: number;
  output_tokens?: number;
  completion_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

function toWorkBuddyTokens(u?: WorkBuddyUsage): TokenAmount {
  if (!u) return emptyTokenAmount();
  const rawInput = u.input_tokens ?? u.prompt_tokens ?? 0;
  const cacheRead = u.cache_read_input_tokens ?? 0;
  const isOpenAiTotalInput =
    (u.prompt_tokens !== undefined && u.input_tokens === undefined) ||
    (cacheRead >= 5_000 && rawInput >= cacheRead);
  const uncachedInput = isOpenAiTotalInput
    ? Math.max(0, rawInput - cacheRead)
    : rawInput;
  return {
    burn: {
      input: uncachedInput,
      output: u.output_tokens ?? u.completion_tokens ?? 0,
    },
    cache: {
      read: cacheRead,
      write: u.cache_creation_input_tokens ?? 0,
    },
  };
}

function nonEmptyStr(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const trimmed = v.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function cleanUserText(raw: string): string {
  const m = USER_QUERY_TAG_RE.exec(raw);
  if (m && m[1]?.trim()) {
    return m[1].trim();
  }
  let cleaned = raw;
  for (const re of SYNTHETIC_XML_TAGS) {
    cleaned = cleaned.replace(re, "");
  }
  return cleaned.trim();
}

function parseFunctionCallResult(
  rawOutput: unknown,
  providerData: Record<string, unknown> | undefined,
  d: Record<string, unknown>,
): { text: string; isError: boolean; exitCode?: number; durationMs?: number } {
  const candidate =
    (typeof rawOutput === "string" && rawOutput.length === 0 ? undefined : rawOutput) ??
    providerData?.toolResult;

  let text = "";
  let exitCode =
    typeof providerData?.exitCode === "number"
      ? providerData.exitCode
      : typeof providerData?.exit_code === "number"
        ? providerData.exit_code
        : undefined;
  let isError =
    Boolean(providerData?.error) ||
    d.status === "failed" ||
    d.isError === true ||
    d.is_error === true;

  const inspectObj = (obj: Record<string, unknown>) => {
    if (exitCode == null) {
      if (typeof obj.exitCode === "number") exitCode = obj.exitCode;
      else if (typeof obj.exit_code === "number") exitCode = obj.exit_code;
    }
    if (obj.isError === true || obj.is_error === true) isError = true;
    const directOut = nonEmptyStr(obj.output);
    const contentText = extractTextContent(obj.content);
    if (directOut) {
      text = directOut;
    } else if (contentText) {
      text = contentText;
    } else {
      const parts = [
        nonEmptyStr(obj.stderr),
        nonEmptyStr(obj.stdout),
        nonEmptyStr(obj.message),
      ].filter((v): v is string => Boolean(v));
      text = parts.length > 0 ? parts.join("\n") : JSON.stringify(obj);
    }
  };

  if (typeof candidate === "string") {
    const obj = tryParseJsonObj(candidate);
    if (obj) inspectObj(obj);
    else text = candidate;
  } else if (Array.isArray(candidate)) {
    text = extractTextContent(candidate);
  } else if (candidate && typeof candidate === "object") {
    inspectObj(candidate as Record<string, unknown>);
  }

  if (!text) {
    const errObj =
      providerData?.error && typeof providerData.error === "object"
        ? (providerData.error as Record<string, unknown>)
        : undefined;
    text =
      nonEmptyStr(providerData?.error) ??
      nonEmptyStr(errObj?.message) ??
      nonEmptyStr(d.error) ??
      "";
  }

  if (exitCode == null && text) {
    const m =
      /^Exit code:\s*(-?\d+)/im.exec(text) ??
      /Process exited with code\s+(-?\d+)/im.exec(text);
    if (m?.[1]) {
      const n = Number(m[1]);
      if (Number.isFinite(n)) exitCode = n;
    } else {
      exitCode = extractExitCodeFromText(text);
    }
  }
  if (exitCode != null && exitCode !== 0) {
    isError = true;
  }

  const durationMs =
    typeof providerData?.durationMs === "number"
      ? providerData.durationMs
      : typeof d.durationMs === "number"
        ? d.durationMs
        : undefined;

  return { text, isError, exitCode, durationMs };
}

function walkWorkBuddyFiles(
  rootDir: string,
  lookbackSinceMs?: number,
): Array<{ filePath: string; fileSize: number; mtimeMs: number }> {
  if (!existsSync(rootDir)) return [];
  const out: Array<{ filePath: string; fileSize: number; mtimeMs: number }> = [];

  const visit = (dir: string, depth: number) => {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      if (name === "tool-results" || name.endsWith(".file-rollback.ndjson")) {
        continue;
      }
      const full = join(dir, name);
      let st;
      try {
        st = statSync(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        if (depth < MAX_WALK_DEPTH) {
          visit(full, depth + 1);
        }
      } else if (st.isFile() && name.endsWith(".jsonl")) {
        if (lookbackSinceMs != null && st.mtimeMs < lookbackSinceMs) {
          continue;
        }
        out.push({
          filePath: full,
          fileSize: st.size,
          mtimeMs: Math.floor(st.mtimeMs),
        });
      }
    }
  };

  visit(rootDir, 0);
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

function lookupWorkBuddyDbMeta(
  workbuddyRoot: string,
  candidateIds: readonly string[],
): { cwd?: string; title?: string } | undefined {
  const dbPath = join(workbuddyRoot, "workbuddy.db");
  if (!existsSync(dbPath)) return undefined;

  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      db.exec("PRAGMA busy_timeout = 3000;");
    } catch {
      // Ignore pragma failures on read-only handles.
    }

    const queryIds = candidateIds.filter(Boolean);
    if (queryIds.length === 0) return undefined;

    try {
      const stmt = db.prepare(
        `SELECT cwd, title, custom_title FROM sessions WHERE id = ? AND deleted_at IS NULL LIMIT 1`,
      );
      for (const id of queryIds) {
        const row = stmt.get(id) as Record<string, unknown> | undefined;
        if (!row) continue;
        const cwd = nonEmptyStr(row.cwd);
        const title = nonEmptyStr(row.custom_title) ?? nonEmptyStr(row.title);
        if (cwd || title) return { cwd, title };
      }
    } catch {
      // Fallback for minimal test schemas without deleted_at / title columns
      const stmt = db.prepare(`SELECT cwd FROM sessions WHERE id = ? LIMIT 1`);
      for (const id of queryIds) {
        const row = stmt.get(id) as Record<string, unknown> | undefined;
        const cwd = nonEmptyStr(row?.cwd);
        if (cwd) return { cwd };
      }
    }
    return undefined;
  } catch {
    return undefined;
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close errors.
    }
  }
}

export class WorkBuddyTraceSource implements TraceSource {
  readonly agent: AgentKind = "workbuddy";
  private readonly rootDir: string;
  private readonly workbuddyRoot: string;

  constructor(options: WorkBuddySourceOptions = {}) {
    this.rootDir = options.rootDir ?? join(homedir(), ".workbuddy", "projects");
    this.workbuddyRoot = options.workbuddyRoot ?? dirname(this.rootDir);
  }

  async discoverFiles(lookbackSinceMs?: number): Promise<SourceFileEntry[]> {
    const files = walkWorkBuddyFiles(this.rootDir, lookbackSinceMs);
    return files.map((f) => ({
      filePath: f.filePath,
      agent: "workbuddy",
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

    const isSubagentFile = WORKBUDDY_SUBAGENT_RE.test(entry.filePath);
    const fileStem = basename(entry.filePath, ".jsonl");
    const parentMatch = WORKBUDDY_SUBAGENT_PARENT_RE.exec(entry.filePath);
    const subagentParentFromPath = parentMatch?.[1];

    let rawSessionId = resume?.sessionId?.startsWith("workbuddy:")
      ? resume.sessionId.slice("workbuddy:".length)
      : isSubagentFile && subagentParentFromPath
        ? `${subagentParentFromPath}:${fileStem}`
        : fileStem;
    let sessionId = resume?.sessionId ?? `workbuddy:${rawSessionId}`;
    let parentSessionId = subagentParentFromPath;
    let subagentType: string | undefined = isSubagentFile ? "subagent" : undefined;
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
        provider: "workbuddy",
        tokens: emptyTokenAmount(),
        rawByteOffset: byteOffset,
      };
      turns.push(t);
      lastAssistantTurn = t;
      return t;
    };

    const handleToolResultBlocks = (content: unknown, ts: number) => {
      if (!Array.isArray(content)) return;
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
    };

    const handleUserText = (content: unknown, ts: number, byteOffset: number, rawUuid: unknown) => {
      const rawText = extractTextContent(content);
      const text = cleanUserText(rawText);
      const cleaned = text.replace(/\s+/g, " ").trim();
      if (cleaned && !cleaned.startsWith("<")) {
        lastAssistantTurn = null;
        if (!title && !cleaned.startsWith("/") && cleaned.length >= 4) {
          title = capString(cleaned.replace(/\*\*/g, "").replace(/`/g, ""), 80);
        }
        const seq = turnSeq++;
        const turnId = `${sessionId}:${String(rawUuid ?? `u_${seq}`)}`;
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
    };

    const handleToolUseBlocks = (content: unknown, turnId: string, ts: number) => {
      if (!Array.isArray(content)) return;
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
    };

    for (const { line, byteOffset } of lines) {
      let d: Record<string, unknown>;
      try {
        d = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (!d || typeof d !== "object") continue;

      if (!isSubagentFile && d.isSidechain === true) continue;

      const type = typeof d.type === "string" ? d.type : "";
      const lineSid =
        nonEmptyStr(d.sessionId) ??
        (type === "session-meta" ? nonEmptyStr(d.id) : undefined);
      if (lineSid) {
        if (isSubagentFile && !parentSessionId) {
          parentSessionId = lineSid;
        }
        if (!resume?.sessionId && turns.length === 0 && invocations.length === 0) {
          rawSessionId = isSubagentFile
            ? lineSid.endsWith(`:${fileStem}`)
              ? lineSid
              : `${lineSid}:${fileStem}`
            : lineSid;
          sessionId = `workbuddy:${rawSessionId}`;
        }
      }
      const explicitParentSid =
        nonEmptyStr(d.parentSessionId) ?? nonEmptyStr(d.parent_session_id);
      if (explicitParentSid) {
        parentSessionId = explicitParentSid;
      }
      const explicitSubType =
        nonEmptyStr(d.subagentType) ??
        nonEmptyStr(d.subagent_type) ??
        nonEmptyStr(d.agentType);
      if (explicitSubType) {
        subagentType = explicitSubType;
      }

      if (typeof d.cwd === "string" && d.cwd && !cwd) {
        cwd = d.cwd;
        projectKey = deriveProjectKey(cwd);
      }
      if (typeof d.gitBranch === "string" && d.gitBranch && !gitBranch) {
        gitBranch = d.gitBranch;
      }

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

      const ts = parseTimestamp(d.timestamp ?? d.ts ?? d.createdAt, entry.mtimeMs);
      if (startedAt == null) startedAt = ts;
      if (ts > lastActiveAt) lastActiveAt = ts;

      if (type === "session-meta") {
        const meta = d.meta as Record<string, unknown> | undefined;
        const metaModel = nonEmptyStr(d.model) ?? nonEmptyStr(meta?.model);
        if (metaModel) currentModel = metaModel;
        const metaTitle = nonEmptyStr(meta?.["codebuddy.ai/sessionTitle"]);
        if (!title && metaTitle) {
          title = capString(metaTitle, 80);
        }
        continue;
      }

      const msg = (d.message ?? {}) as Record<string, unknown>;

      if (type === "user") {
        const content = msg.content ?? d.content;
        handleToolResultBlocks(content, ts);
        handleUserText(content, ts, byteOffset, d.uuid);
        continue;
      }

      if (type === "assistant") {
        const model = nonEmptyStr(msg.model) ?? nonEmptyStr(d.model) ?? currentModel;
        if (model) currentModel = model;
        const content = msg.content ?? d.content;
        const text = extractTextContent(content);
        const hasToolUse =
          Array.isArray(content) &&
          content.some(
            (b) =>
              b &&
              typeof b === "object" &&
              (b as Record<string, unknown>).type === "tool_use",
          );
        const tokens = toWorkBuddyTokens(msg.usage as WorkBuddyUsage | undefined);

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
        const turn: TraceTurn = {
          turnId,
          sessionId,
          seq,
          role: "assistant",
          timestamp: ts,
          model,
          provider: "workbuddy",
          textContent: text || undefined,
          stopReason: typeof msg.stop_reason === "string" ? msg.stop_reason : undefined,
          tokens,
          rawByteOffset: byteOffset,
        };
        turns.push(turn);
        lastAssistantTurn = turn;
        handleToolUseBlocks(content, turnId, ts);
        continue;
      }

      // Native WorkBuddy format: type === "message" | "function_call" | "function_call_result"
      if (type === "message") {
        const providerData = d.providerData as Record<string, unknown> | undefined;
        if (providerData?.isMeta === true || providerData?.isCompactInternal === true) {
          continue;
        }
        const model =
          nonEmptyStr(providerData?.model) ??
          nonEmptyStr(providerData?.requestModelName) ??
          nonEmptyStr(providerData?.requestModelId) ??
          nonEmptyStr(msg.model) ??
          nonEmptyStr(d.model) ??
          currentModel;
        if (model) currentModel = model;

        const rawContent = d.content ?? msg.content;
        if (providerData?.isCompacted === true || providerData?.isSummary === true) {
          const seq = turnSeq++;
          turns.push({
            turnId: `${sessionId}:${String(d.uuid ?? `c_${seq}`)}`,
            sessionId,
            seq,
            role: "compaction",
            timestamp: ts,
            model,
            provider: "workbuddy",
            textContent: extractTextContent(rawContent) || undefined,
            tokens: emptyTokenAmount(),
            rawByteOffset: byteOffset,
          });
          lastAssistantTurn = null;
          continue;
        }

        const role = nonEmptyStr(d.role) ?? nonEmptyStr(msg.role);
        if (role === "user") {
          handleToolResultBlocks(rawContent, ts);
          handleUserText(rawContent, ts, byteOffset, d.uuid);
        } else if (role === "assistant") {
          const text = extractTextContent(rawContent);
          const usage = (msg.usage ?? providerData?.usage) as WorkBuddyUsage | undefined;
          const tokens = toWorkBuddyTokens(usage);
          const stopReason =
            typeof msg.stop_reason === "string"
              ? msg.stop_reason
              : providerData?.isPartialAborted === true
                ? "aborted"
                : providerData?.error
                  ? "error"
                  : d.status === "completed"
                    ? "stop"
                    : undefined;
          const seq = turnSeq++;
          const turnId = `${sessionId}:${String(d.uuid ?? `a_${seq}`)}`;
          const turn: TraceTurn = {
            turnId,
            sessionId,
            seq,
            role: "assistant",
            timestamp: ts,
            model,
            provider: "workbuddy",
            textContent: text || undefined,
            stopReason,
            tokens,
            rawByteOffset: byteOffset,
          };
          turns.push(turn);
          lastAssistantTurn = turn;
          handleToolUseBlocks(rawContent, turnId, ts);
        }
        continue;
      }

      if (type === "function_call") {
        const turn = ensureAssistantTurn(ts, byteOffset);
        const callId =
          nonEmptyStr(d.callId) ??
          nonEmptyStr(d.call_id) ??
          nonEmptyStr(d.id) ??
          `call_${invSeq}`;
        const rawToolName = nonEmptyStr(d.name) ?? "unknown";
        const args = d.arguments ?? d.input;
        const inv = buildToolInvocation({
          sessionId,
          turnId: turn.turnId,
          toolCallId: callId,
          seq: invSeq++,
          timestamp: ts,
          rawToolName,
          args,
        });
        invocations.push(inv);
        pendingByCallId.set(callId, inv);
        continue;
      }

      if (type === "function_call_result") {
        const callId =
          nonEmptyStr(d.callId) ?? nonEmptyStr(d.call_id) ?? nonEmptyStr(d.id) ?? "";
        if (!callId) continue;
        const providerData = d.providerData as Record<string, unknown> | undefined;
        const parsed = parseFunctionCallResult(d.output, providerData, d);
        const resultBytes = Buffer.byteLength(parsed.text, "utf8");
        const pending = pendingByCallId.get(callId);
        if (pending) {
          closeToolInvocation(pending, {
            timestamp: ts,
            isError: parsed.isError,
            exitCode: parsed.exitCode,
            errorText: parsed.isError ? parsed.text : undefined,
            durationMs: parsed.durationMs,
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
            errorSnippet: parsed.isError ? capString(parsed.text.trim(), 1024) : undefined,
            durationMs: parsed.durationMs,
            resultBytes,
          });
        }
      }
    }

    if (!cwd || !title) {
      const dbMeta = lookupWorkBuddyDbMeta(this.workbuddyRoot, [
        rawSessionId,
        ...(parentSessionId ? [parentSessionId] : []),
        fileStem,
      ]);
      if (dbMeta) {
        if (!cwd && dbMeta.cwd) {
          cwd = dbMeta.cwd;
          projectKey = deriveProjectKey(cwd);
        }
        if (!title && dbMeta.title) {
          title = capString(dbMeta.title, 80);
        }
      }
    }

    const normalizedParentSessionId = parentSessionId
      ? parentSessionId.startsWith("workbuddy:")
        ? parentSessionId
        : `workbuddy:${parentSessionId}`
      : undefined;
    const resolvedSubagentType =
      subagentType ?? (normalizedParentSessionId ? "subagent" : undefined);

    return {
      session: {
        sessionId,
        agent: "workbuddy",
        filePath: entry.filePath,
        cwd,
        projectKey,
        gitBranch,
        title,
        parentSessionId: normalizedParentSessionId,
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
