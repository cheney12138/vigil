/**
 * Driven Adapter · DeepSeek Harness (`dsh`) 会话数据源（~/.dsh/sessions/.../*.jsonl）
 *
 * 支持：
 * - `$DSH_HOME/sessions` 或 `~/.dsh/sessions`（支持 `rootDir` 注入，目录不存在时安静返回空列表）
 * - 纯文本 `.jsonl`（增量字节偏移）与 `.jsonl.zst` / `.jsonl.zstd`（优先内置 `zlib.zstdDecompressSync` 或 `zstd -dc`，不支持时安全跳过不报错）
 * - 会话元信息（`cwd`, `projectKey`, `parentSessionId` 规范化 `dsh:<id>`, `subagentType`）
 * - user / assistant / compaction 轮次、四口径 token（`prompt_tokens` 含缓存时扣减 `prompt_cache_hit_tokens`）
 * - `tool/call` 与 `tool/result`（含跨批配对与 `resultBytes`）
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import * as zlib from "node:zlib";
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

export interface DshSourceOptions {
  rootDir?: string;
  dshRoot?: string;
  sessionsDir?: string;
}

const MAX_WALK_DEPTH = 5;

const SILENT_EVENT_TYPES = new Set([
  "hook/invoked",
  "hook/result",
  "hook_invoked",
  "hook_result",
]);

function asObj(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
}

function nonEmptyStr(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const trimmed = v.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function toFiniteNonNeg(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0;
}

function isDshZstdFile(filePath: string): boolean {
  const lower = filePath.trim().toLowerCase();
  return lower.endsWith(".jsonl.zst") || lower.endsWith(".jsonl.zstd");
}

function isDshSessionFileName(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.endsWith(".jsonl") || lower.endsWith(".jsonl.zst") || lower.endsWith(".jsonl.zstd");
}

function stripDshExtension(fileName: string): string {
  const lower = fileName.toLowerCase();
  if (lower.endsWith(".jsonl.zstd")) return fileName.slice(0, -".jsonl.zstd".length);
  if (lower.endsWith(".jsonl.zst")) return fileName.slice(0, -".jsonl.zst".length);
  if (lower.endsWith(".jsonl")) return fileName.slice(0, -".jsonl".length);
  return fileName;
}

function inferDshSessionIdFromPath(filePath: string): string {
  const baseName = basename(filePath);
  const stem = stripDshExtension(baseName);
  if (stem.length > 0 && stem.toLowerCase() !== "session") {
    return stem;
  }
  const parentDir = basename(dirname(filePath));
  if (
    parentDir.length > 0 &&
    parentDir !== "." &&
    parentDir !== "/" &&
    parentDir !== "sessions"
  ) {
    return parentDir;
  }
  return stem.length > 0 ? stem : "unknown-dsh-session";
}

function decodeDshZstdFile(filePath: string): string | null {
  let buf: Buffer;
  try {
    buf = readFileSync(filePath);
  } catch {
    return null;
  }

  const zstdDecompressSync = (
    zlib as unknown as { zstdDecompressSync?: (input: Uint8Array) => Buffer }
  ).zstdDecompressSync;

  if (typeof zstdDecompressSync === "function") {
    try {
      return zstdDecompressSync(buf).toString("utf8");
    } catch {
      // Fall through to CLI fallback or graceful skip.
    }
  }

  try {
    return execFileSync("zstd", ["-dc", filePath], {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return null;
  }
}

function toDshTokens(usage?: Record<string, unknown>): TokenAmount {
  if (!usage) return emptyTokenAmount();
  const rawInput = toFiniteNonNeg(
    usage.input_tokens ?? usage.prompt_tokens ?? usage.inputTokens ?? usage.promptTokens,
  );
  const cacheRead = toFiniteNonNeg(
    usage.cache_read_input_tokens ??
      usage.prompt_cache_hit_tokens ??
      usage.cacheReadTokens ??
      usage.cached_tokens,
  );
  const cacheWrite = toFiniteNonNeg(
    usage.cache_creation_input_tokens ?? usage.cacheWriteTokens,
  );
  const output = toFiniteNonNeg(
    usage.output_tokens ??
      usage.completion_tokens ??
      usage.outputTokens ??
      usage.completionTokens,
  );

  const details = asObj(usage.completion_tokens_details);
  const reasoningRaw =
    usage.reasoning_tokens ?? usage.reasoningTokens ?? details?.reasoning_tokens;
  const reasoning =
    typeof reasoningRaw === "number" && Number.isFinite(reasoningRaw) && reasoningRaw >= 0
      ? reasoningRaw
      : undefined;

  const inputIncludesCache =
    usage.prompt_tokens != null ||
    usage.promptTokens != null ||
    usage.prompt_cache_hit_tokens != null ||
    usage.cached_tokens != null;
  const burnInput = inputIncludesCache ? Math.max(0, rawInput - cacheRead) : rawInput;

  return {
    burn: {
      input: burnInput,
      output,
      ...(reasoning != null ? { reasoning } : {}),
    },
    cache: {
      read: cacheRead,
      write: cacheWrite,
    },
  };
}

function hasNonZeroTokens(t: TokenAmount): boolean {
  return (
    t.burn.input > 0 ||
    t.burn.output > 0 ||
    (t.burn.reasoning ?? 0) > 0 ||
    t.cache.read > 0 ||
    t.cache.write > 0
  );
}

function pickCwd(obj?: Record<string, unknown>): string | undefined {
  if (!obj) return undefined;
  return (
    nonEmptyStr(obj.cwd) ??
    nonEmptyStr(obj.workspace) ??
    nonEmptyStr(obj.projectDir) ??
    nonEmptyStr(obj.project_dir) ??
    nonEmptyStr(obj.workingDirectory)
  );
}

function extractDshPromptText(
  data: Record<string, unknown>,
  root: Record<string, unknown>,
): string {
  for (const source of [data, root]) {
    for (const key of ["prompt", "text", "content", "userMessage", "user_message"]) {
      const extracted = extractTextContent(source[key]).trim();
      if (extracted) return extracted;
    }
    const msg = source.message;
    if (typeof msg === "string" && msg.trim()) return msg.trim();
    const msgObj = asObj(msg);
    if (msgObj) {
      const extracted = extractTextContent(msgObj.content ?? msgObj.text).trim();
      if (extracted) return extracted;
    }
  }
  return "";
}

function parseDshArgs(raw: unknown): unknown {
  if (typeof raw === "string") {
    return tryParseJsonObj(raw) ?? raw;
  }
  return raw;
}

function isSessionHeaderObj(
  d: Record<string, unknown>,
  rawType: string | undefined,
  headerSeen: boolean,
): boolean {
  const typeLower = rawType?.toLowerCase();
  if (
    typeLower === "session_header" ||
    typeLower === "session/header" ||
    typeLower === "header" ||
    typeLower === "session"
  ) {
    return true;
  }
  if (headerSeen || rawType !== undefined) {
    return false;
  }
  return (
    typeof d.id === "string" ||
    typeof d.sessionId === "string" ||
    typeof d.session_id === "string" ||
    d.createdAt !== undefined ||
    d.created_at !== undefined ||
    typeof d.workspace === "string" ||
    typeof d.projectDir === "string" ||
    typeof d.agentPreset === "string"
  );
}

function resolveDshSessionsDir(options: DshSourceOptions): string {
  if (options.sessionsDir) return options.sessionsDir;
  if (options.rootDir) return options.rootDir;
  if (options.dshRoot) return join(options.dshRoot, "sessions");
  const envHome = process.env.DSH_HOME?.trim();
  const base = envHome && envHome.length > 0 ? envHome : join(homedir(), ".dsh");
  return join(base, "sessions");
}

export class DshTraceSource implements TraceSource {
  readonly agent: AgentKind = "dsh";
  private readonly sessionsDir: string;

  constructor(options: DshSourceOptions = {}) {
    this.sessionsDir = resolveDshSessionsDir(options);
  }

  async discoverFiles(lookbackSinceMs?: number): Promise<SourceFileEntry[]> {
    if (!existsSync(this.sessionsDir)) return [];

    const out: SourceFileEntry[] = [];
    const walk = (dir: string, depth: number): void => {
      let entries: string[];
      try {
        entries = readdirSync(dir);
      } catch {
        return;
      }
      for (const name of entries) {
        const full = join(dir, name);
        let st;
        try {
          st = statSync(full);
        } catch {
          continue;
        }
        if (st.isDirectory()) {
          if (depth < MAX_WALK_DEPTH) {
            walk(full, depth + 1);
          }
          continue;
        }
        if (!st.isFile() || !isDshSessionFileName(name)) continue;
        if (lookbackSinceMs != null && st.mtimeMs < lookbackSinceMs) continue;
        out.push({
          filePath: full,
          agent: "dsh",
          fileSize: st.size,
          mtimeMs: Math.floor(st.mtimeMs),
        });
      }
    };

    walk(this.sessionsDir, 0);
    return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
  }

  async readIncremental(
    entry: SourceFileEntry,
    fromOffset: number,
    resume?: ResumeContext,
  ): Promise<ParsedTraceBatch> {
    let lines: Array<{ line: string; byteOffset: number }>;
    let newByteOffset: number;

    if (isDshZstdFile(entry.filePath)) {
      if (fromOffset >= entry.fileSize) {
        lines = [];
        newByteOffset = entry.fileSize;
      } else {
        const text = decodeDshZstdFile(entry.filePath);
        if (text === null) {
          return {
            session: {
              sessionId:
                resume?.sessionId ?? `dsh:${inferDshSessionIdFromPath(entry.filePath)}`,
              agent: "dsh",
              filePath: entry.filePath,
              cwd: resume?.cwd,
              projectKey: resume?.projectKey,
              startedAt: entry.mtimeMs,
              lastActiveAt: entry.mtimeMs,
            },
            turns: [],
            invocations: [],
            pendingResults: [],
            newByteOffset: entry.fileSize,
          };
        }
        lines = text
          .split(/\r?\n/u)
          .map((l) => l.trim())
          .filter(Boolean)
          .map((line) => ({ line, byteOffset: 0 }));
        newByteOffset = entry.fileSize;
      }
    } else {
      const res = readLinesIncremental(entry.filePath, fromOffset, entry.fileSize);
      lines = res.lines;
      newByteOffset = res.newByteOffset;
    }

    let rawSessionId = resume?.sessionId?.startsWith("dsh:")
      ? resume.sessionId.slice("dsh:".length)
      : inferDshSessionIdFromPath(entry.filePath);
    let sessionId = resume?.sessionId ?? `dsh:${rawSessionId}`;
    let cwd = resume?.cwd;
    let projectKey = resume?.projectKey;
    let gitBranch: string | undefined;
    let title: string | undefined;
    let rawParentId: string | undefined;
    let subagentType: string | undefined;
    let defaultModel = resume?.lastModel;
    let startedAt: number | undefined;
    let lastActiveAt = 0;

    let turnSeq = resume?.nextTurnSeq ?? 0;
    let invSeq = resume?.nextInvocationSeq ?? 0;
    let headerSeen = false;

    const turns: TraceTurn[] = [];
    const invocations: ToolInvocation[] = [];
    const pendingByCallId = new Map<string, ToolInvocation>();
    const pendingResults: Array<ToolResultEvent & { sessionId: string }> = [];
    const seenSeqs = new Set<number>();
    const seenToolCallIds = new Set<string>();

    let lastAssistantTurn: TraceTurn | null = null;
    let lastAssistantSynthetic = false;

    const ensureAssistantTurn = (ts: number, byteOffset: number): TraceTurn => {
      if (lastAssistantTurn) return lastAssistantTurn;
      const seq = turnSeq++;
      const t: TraceTurn = {
        turnId: `${sessionId}:a_${seq}`,
        sessionId,
        seq,
        role: "assistant",
        timestamp: ts,
        model: defaultModel,
        provider: "deepseek",
        tokens: emptyTokenAmount(),
        rawByteOffset: byteOffset,
      };
      turns.push(t);
      lastAssistantTurn = t;
      lastAssistantSynthetic = true;
      return t;
    };

    const emitInvocation = (
      ts: number,
      byteOffset: number,
      rawCallId: string | undefined,
      rawToolName: string,
      args: unknown,
      targetTurn?: TraceTurn,
    ): boolean => {
      if (rawCallId && seenToolCallIds.has(rawCallId)) return false;
      if (rawCallId) seenToolCallIds.add(rawCallId);
      const callId = rawCallId ?? `dsh_call_${invSeq}`;
      const ownerTurn = targetTurn ?? ensureAssistantTurn(ts, byteOffset);
      const inv = buildToolInvocation({
        sessionId,
        turnId: ownerTurn.turnId,
        toolCallId: callId,
        seq: invSeq++,
        timestamp: ts,
        rawToolName,
        args,
      });
      invocations.push(inv);
      pendingByCallId.set(callId, inv);
      return true;
    };

    for (const { line, byteOffset } of lines) {
      const d = tryParseJsonObj(line);
      if (!d) continue;

      const rawType = nonEmptyStr(d.type);

      if (isSessionHeaderObj(d, rawType, headerSeen)) {
        headerSeen = true;
        const header = asObj(d.data) ?? asObj(d.header) ?? d;
        const headerSid =
          nonEmptyStr(header.id) ??
          nonEmptyStr(header.sessionId) ??
          nonEmptyStr(header.session_id);
        if (
          headerSid &&
          !resume?.sessionId &&
          turns.length === 0 &&
          invocations.length === 0
        ) {
          rawSessionId = headerSid;
          sessionId = `dsh:${rawSessionId}`;
        }
        const headerCwd = pickCwd(header) ?? pickCwd(d);
        if (headerCwd && !cwd) {
          cwd = headerCwd;
          projectKey = deriveProjectKey(cwd);
        }
        const gitObj = asObj(header.git) ?? asObj(d.git);
        const branch =
          nonEmptyStr(header.gitBranch) ??
          nonEmptyStr(header.git_branch) ??
          nonEmptyStr(gitObj?.branch) ??
          nonEmptyStr(d.gitBranch);
        if (branch && !gitBranch) gitBranch = branch;

        const model = nonEmptyStr(header.model) ?? nonEmptyStr(d.model);
        if (model) defaultModel = model;

        const parentId =
          nonEmptyStr(header.parentSessionId) ??
          nonEmptyStr(header.parent_session_id) ??
          nonEmptyStr(header.parentSession) ??
          nonEmptyStr(d.parentSessionId) ??
          nonEmptyStr(d.parent_session_id);
        if (parentId && !rawParentId) rawParentId = parentId;

        const preset =
          nonEmptyStr(header.agentPreset) ??
          nonEmptyStr(header.agent_preset) ??
          nonEmptyStr(header.subagentType) ??
          nonEmptyStr(header.subagent_type) ??
          nonEmptyStr(d.subagentType) ??
          nonEmptyStr(d.subagent_type);
        const delegationDepth =
          typeof header.delegationDepth === "number"
            ? header.delegationDepth
            : typeof header.delegation_depth === "number"
              ? header.delegation_depth
              : undefined;
        if (
          preset &&
          !subagentType &&
          (rawParentId !== undefined || (delegationDepth !== undefined && delegationDepth > 0))
        ) {
          subagentType = preset;
        }

        const createdTs = parseTimestamp(
          header.createdAt ??
            header.created_at ??
            header.time ??
            header.timestamp ??
            d.createdAt ??
            d.time ??
            d.timestamp,
          entry.mtimeMs,
        );
        if (startedAt == null) startedAt = createdTs;
        if (createdTs > lastActiveAt) lastActiveAt = createdTs;
        continue;
      }

      if (typeof d.seq === "number" && Number.isFinite(d.seq)) {
        if (seenSeqs.has(d.seq)) continue;
        seenSeqs.add(d.seq);
      }

      const data = asObj(d.data) ?? asObj(d.payload) ?? d;

      if (!cwd) {
        const eventCwd = pickCwd(data) ?? pickCwd(d);
        if (eventCwd) {
          cwd = eventCwd;
          projectKey = deriveProjectKey(cwd);
        }
      }
      if (!defaultModel) {
        const m = nonEmptyStr(data.model) ?? nonEmptyStr(d.model);
        if (m) defaultModel = m;
      }
      if (!rawParentId) {
        const p =
          nonEmptyStr(data.parentSessionId) ??
          nonEmptyStr(data.parent_session_id) ??
          nonEmptyStr(d.parentSessionId) ??
          nonEmptyStr(d.parent_session_id);
        if (p) rawParentId = p;
      }
      if (!subagentType) {
        const st =
          nonEmptyStr(data.subagentType) ??
          nonEmptyStr(data.subagent_type) ??
          nonEmptyStr(d.subagentType) ??
          nonEmptyStr(d.subagent_type);
        if (st) subagentType = st;
      }

      if (d.ignorable === true) continue;
      const typeLower = rawType?.toLowerCase();
      if (!typeLower || SILENT_EVENT_TYPES.has(typeLower)) continue;

      const ts = parseTimestamp(
        d.time ?? d.ts ?? d.timestamp ?? d.createdAt ?? data.time ?? data.ts ?? data.timestamp,
        lastActiveAt || entry.mtimeMs,
      );
      if (startedAt == null) startedAt = ts;
      if (ts > lastActiveAt) lastActiveAt = ts;

      if (
        typeLower === "user/message" ||
        typeLower === "user_message" ||
        typeLower === "turn/start" ||
        typeLower === "turn_start"
      ) {
        const promptText = extractDshPromptText(data, d);
        if (promptText) {
          lastAssistantTurn = null;
          lastAssistantSynthetic = false;
          const cleaned = promptText.replace(/\s+/g, " ").trim();
          if (!title && !cleaned.startsWith("/") && cleaned.length >= 4) {
            title = capString(cleaned.replace(/\*\*/g, "").replace(/`/g, ""), 80);
          }
          const seq = turnSeq++;
          const turnId = nonEmptyStr(d.id)
            ? `${sessionId}:${String(d.id)}`
            : `${sessionId}:u_${seq}`;
          turns.push({
            turnId,
            sessionId,
            seq,
            role: "user",
            timestamp: ts,
            textContent: promptText,
            tokens: emptyTokenAmount(),
            rawByteOffset: byteOffset,
          });
        }
        continue;
      }

      if (typeLower === "tool/call" || typeLower === "tool_call") {
        const fnObj = asObj(data.function);
        const rawCallId =
          nonEmptyStr(data.callId) ??
          nonEmptyStr(data.call_id) ??
          nonEmptyStr(data.toolCallId) ??
          nonEmptyStr(data.tool_call_id) ??
          nonEmptyStr(data.id) ??
          nonEmptyStr(d.callId) ??
          nonEmptyStr(d.toolCallId);
        const rawToolName =
          nonEmptyStr(data.name) ??
          nonEmptyStr(data.tool) ??
          nonEmptyStr(data.toolName) ??
          nonEmptyStr(data.tool_name) ??
          nonEmptyStr(fnObj?.name) ??
          nonEmptyStr(d.name) ??
          nonEmptyStr(d.tool) ??
          "unknown";
        const rawArgs =
          data.input ??
          data.args ??
          data.arguments ??
          fnObj?.arguments ??
          d.input ??
          d.args;
        emitInvocation(ts, byteOffset, rawCallId, rawToolName, parseDshArgs(rawArgs));
        continue;
      }

      if (typeLower === "tool/result" || typeLower === "tool_result") {
        const callId =
          nonEmptyStr(data.callId) ??
          nonEmptyStr(data.call_id) ??
          nonEmptyStr(data.toolCallId) ??
          nonEmptyStr(data.tool_call_id) ??
          nonEmptyStr(data.id) ??
          nonEmptyStr(d.callId) ??
          nonEmptyStr(d.toolCallId) ??
          "";
        if (!callId) continue;

        const rawError = data.error ?? d.error;
        const errorText =
          nonEmptyStr(extractTextContent(rawError)) ??
          nonEmptyStr(asObj(rawError)?.message);
        const stderr = nonEmptyStr(data.stderr) ?? nonEmptyStr(d.stderr);
        const statusLower = nonEmptyStr(data.status)?.toLowerCase();
        const isError =
          data.isError === true ||
          data.is_error === true ||
          d.isError === true ||
          d.is_error === true ||
          data.ok === false ||
          data.success === false ||
          statusLower === "error" ||
          statusLower === "failed" ||
          errorText !== undefined;

        const outputRaw =
          data.output ?? data.result ?? data.content ?? data.stdout ?? d.output;
        let resultText = extractTextContent(outputRaw).trim();
        if (!resultText) {
          resultText = [errorText, stderr].filter((v): v is string => v !== undefined).join("\n");
        } else if (isError && errorText && !resultText.includes(errorText)) {
          resultText = `${resultText}\n${errorText}`;
        } else if (isError && stderr && !resultText.includes(stderr)) {
          resultText = `${resultText}\n${stderr}`;
        }

        const rawForBytes =
          resultText ||
          (typeof outputRaw === "string"
            ? outputRaw
            : outputRaw != null
              ? JSON.stringify(outputRaw)
              : "");
        const resultBytes = Buffer.byteLength(rawForBytes, "utf8");

        const explicitExitCode =
          typeof data.exitCode === "number"
            ? data.exitCode
            : typeof data.exit_code === "number"
              ? data.exit_code
              : typeof d.exitCode === "number"
                ? d.exitCode
                : undefined;
        const exitCode = explicitExitCode ?? extractExitCodeFromText(resultText);
        const finalIsError = isError || (exitCode != null && exitCode !== 0);

        const durationMs =
          typeof data.durationMs === "number"
            ? data.durationMs
            : typeof data.duration_ms === "number"
              ? data.duration_ms
              : typeof data.elapsedMs === "number"
                ? data.elapsedMs
                : typeof d.durationMs === "number"
                  ? d.durationMs
                  : undefined;

        const pending = pendingByCallId.get(callId);
        if (pending) {
          closeToolInvocation(pending, {
            timestamp: ts,
            isError: finalIsError,
            exitCode,
            errorText: finalIsError ? resultText : undefined,
            durationMs,
            resultBytes,
          });
          pendingByCallId.delete(callId);
        } else {
          pendingResults.push({
            sessionId,
            toolCallId: callId,
            timestamp: ts,
            isError: finalIsError,
            exitCode,
            errorSnippet: finalIsError ? capString(resultText.trim(), 1024) : undefined,
            durationMs,
            resultBytes,
          });
        }
        continue;
      }

      if (
        typeLower === "assistant/message" ||
        typeLower === "assistant_message" ||
        typeLower === "assistant/text" ||
        typeLower === "assistant_text" ||
        typeLower === "step/end" ||
        typeLower === "step_end"
      ) {
        const messageObj = asObj(data.message);
        const rawContent =
          data.content ?? messageObj?.content ?? data.text ?? d.content ?? d.text;
        const text =
          nonEmptyStr(data.text) ??
          nonEmptyStr(extractTextContent(rawContent)) ??
          nonEmptyStr(messageObj?.text) ??
          "";
        const usageObj = asObj(data.usage) ?? asObj(messageObj?.usage) ?? asObj(d.usage);
        const tokens = toDshTokens(usageObj);
        const model =
          nonEmptyStr(data.model) ??
          nonEmptyStr(messageObj?.model) ??
          nonEmptyStr(d.model) ??
          defaultModel;
        const provider =
          nonEmptyStr(data.provider) ?? nonEmptyStr(d.provider) ?? "deepseek";
        const stopReason =
          nonEmptyStr(data.stopReason) ??
          nonEmptyStr(data.stop_reason) ??
          nonEmptyStr(data.finishReason) ??
          nonEmptyStr(data.finish_reason) ??
          nonEmptyStr(messageObj?.stop_reason) ??
          nonEmptyStr(d.stopReason);

        const embeddedCalls =
          (Array.isArray(data.tool_calls) ? data.tool_calls : undefined) ??
          (Array.isArray(data.toolCalls) ? data.toolCalls : undefined) ??
          (Array.isArray(messageObj?.tool_calls) ? messageObj?.tool_calls : undefined) ??
          (Array.isArray(d.tool_calls) ? d.tool_calls : undefined);
        const contentBlocks = Array.isArray(rawContent) ? rawContent : undefined;
        const hasEmbeddedTools =
          (embeddedCalls != null && embeddedCalls.length > 0) ||
          (contentBlocks != null &&
            contentBlocks.some((b) => {
              const obj = asObj(b);
              return obj?.type === "tool_use" || obj?.type === "tool_call";
            }));

        if (
          !text &&
          !hasEmbeddedTools &&
          !hasNonZeroTokens(tokens) &&
          stopReason === undefined
        ) {
          continue;
        }

        let targetTurn: TraceTurn;
        if (
          lastAssistantTurn &&
          lastAssistantSynthetic &&
          !lastAssistantTurn.textContent &&
          !hasNonZeroTokens(lastAssistantTurn.tokens)
        ) {
          if (text) lastAssistantTurn.textContent = text;
          if (model) lastAssistantTurn.model = model;
          if (stopReason) lastAssistantTurn.stopReason = stopReason;
          lastAssistantTurn.tokens = tokens;
          lastAssistantSynthetic = false;
          targetTurn = lastAssistantTurn;
        } else {
          const seq = turnSeq++;
          const turnId = nonEmptyStr(d.id)
            ? `${sessionId}:${String(d.id)}`
            : `${sessionId}:a_${seq}`;
          targetTurn = {
            turnId,
            sessionId,
            seq,
            role: "assistant",
            timestamp: ts,
            model,
            provider,
            textContent: text || undefined,
            stopReason,
            tokens,
            rawByteOffset: byteOffset,
          };
          turns.push(targetTurn);
          lastAssistantTurn = targetTurn;
          lastAssistantSynthetic = false;
        }

        if (embeddedCalls) {
          for (const rawCall of embeddedCalls) {
            const callObj = asObj(rawCall);
            if (!callObj) continue;
            const fnObj = asObj(callObj.function);
            const rawId =
              nonEmptyStr(callObj.id) ??
              nonEmptyStr(callObj.callId) ??
              nonEmptyStr(callObj.toolCallId);
            const toolName =
              nonEmptyStr(callObj.name) ??
              nonEmptyStr(callObj.tool) ??
              nonEmptyStr(fnObj?.name) ??
              "unknown";
            const rawArgs =
              callObj.input ?? callObj.args ?? callObj.arguments ?? fnObj?.arguments;
            emitInvocation(
              ts,
              byteOffset,
              rawId,
              toolName,
              parseDshArgs(rawArgs),
              targetTurn,
            );
          }
        }

        if (contentBlocks) {
          for (const rawBlock of contentBlocks) {
            const block = asObj(rawBlock);
            if (!block) continue;
            if (block.type === "tool_use" || block.type === "tool_call") {
              const rawId =
                nonEmptyStr(block.id) ??
                nonEmptyStr(block.callId) ??
                nonEmptyStr(block.toolCallId);
              const toolName =
                nonEmptyStr(block.name) ?? nonEmptyStr(block.tool) ?? "unknown";
              const rawArgs = block.input ?? block.args ?? block.arguments;
              emitInvocation(
                ts,
                byteOffset,
                rawId,
                toolName,
                parseDshArgs(rawArgs),
                targetTurn,
              );
            }
          }
        }
        continue;
      }

      if (
        typeLower === "compaction" ||
        typeLower === "session/compact" ||
        typeLower === "compact"
      ) {
        const tokensBefore =
          typeof data.tokensBefore === "number"
            ? data.tokensBefore
            : typeof data.preTokens === "number"
              ? data.preTokens
              : typeof data.tokens_before === "number"
                ? data.tokens_before
                : undefined;
        const rawSummary =
          nonEmptyStr(data.summary) ??
          nonEmptyStr(data.summarySnippet) ??
          nonEmptyStr(data.content) ??
          "Conversation compacted";
        const textContent =
          tokensBefore != null ? `${rawSummary} (preTokens=${tokensBefore})` : rawSummary;
        const seq = turnSeq++;
        turns.push({
          turnId: `${sessionId}:c_${seq}`,
          sessionId,
          seq,
          role: "compaction",
          timestamp: ts,
          textContent: capString(textContent, 512),
          tokens: emptyTokenAmount(),
          rawByteOffset: byteOffset,
        });
        lastAssistantTurn = null;
        lastAssistantSynthetic = false;
      }
    }

    const parentSessionId = rawParentId
      ? rawParentId.startsWith("dsh:")
        ? rawParentId
        : `dsh:${rawParentId}`
      : undefined;
    const resolvedSubagentType =
      subagentType ?? (parentSessionId ? "subagent" : undefined);

    return {
      session: {
        sessionId,
        agent: "dsh",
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
