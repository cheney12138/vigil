/**
 * Driven Adapter · Antigravity (AGY) 会话数据源
 *
 * 数据路径：
 * - Transcripts: ~/.gemini/antigravity/brain/<conversationId>/.system_generated/logs/transcript.jsonl
 * - 元信息（可选只读）：~/.gemini/antigravity/conversation_summaries.db
 *
 * 解析要点：
 * - USER_INPUT：剥离 <CONTEXT_SUMMARY>/<ADDITIONAL_METADATA>/<USER_SETTINGS_CHANGE>/<USER_REQUEST> 包装
 * - PLANNER_RESPONSE：提取 model / tokens（input_tokens / cache_read_tokens / output_tokens）/ tool_calls
 * - AGY tool_calls[].args 的值常为双重 JSON 编码字符串，需安全解包一层后再提取命令与目标路径
 * - GENERIC / TOOL_RESPONSE：按 callId 优先、否则 FIFO 队列配对工具结果，提取退出码、耗时与错误指纹
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  emptyTokenAmount,
  normalizeTool,
  toCommandSkeleton,
  type ActionKind,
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
  capString,
  closeToolInvocation,
  deriveProjectKey,
  extractExitCodeFromText,
  extractTextContent,
  parseTimestamp,
  readLinesIncremental,
  tryParseJsonObj,
} from "./common.js";

export interface AntigravitySourceOptions {
  readonly rootDir?: string;
}

interface AgyConversationMeta {
  readonly cwd?: string;
  readonly title?: string;
  readonly parentConversationId?: string;
  readonly subagentType?: string;
}

const CONTEXT_SUMMARY_BLOCK = /<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/g;
const ADDITIONAL_METADATA_BLOCK = /<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g;
const USER_SETTINGS_BLOCK = /<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g;
const USER_REQUEST_TAG = /<\/?USER_REQUEST>/g;

const AGY_MUTATE_EDIT_TOOLS = new Set([
  "edit_file",
  "mcp_agy-fast_fast_apply_edits",
]);

const AGY_MUTATE_WRITE_TOOLS = new Set([
  "write_file",
  "mcp_agy-fast_fast_write_file",
]);

const AGY_READ_TOOLS = new Set([
  "read_file",
  "mcp_agy-fast_fast_read_slices",
  "mcp_agy-fast_fast_quick_outline",
]);

const AGY_SEARCH_TOOLS = new Set([
  "mcp_agy-fast_fast_batch_search",
  "search_web",
  "read_url_content",
]);

const AGY_EXEC_TOOLS = new Set([
  "mcp_agy-fast_fast_run_checks",
]);

function cleanAgyUserContent(content: string): string {
  return content
    .replace(CONTEXT_SUMMARY_BLOCK, "")
    .replace(ADDITIONAL_METADATA_BLOCK, "")
    .replace(USER_SETTINGS_BLOCK, "")
    .replace(USER_REQUEST_TAG, "")
    .trim();
}

function stripAgyOutputNoise(text: string): string {
  return text
    .replace(/^\s*(?:Created At|Completed At):.*$/gm, "")
    .replace(/^\s*Command output:\s*$/gm, "")
    .trim();
}

function parseAgyOutputDuration(content: string): number | undefined {
  const created = /Created At:\s*([^\n]+)/.exec(content);
  const completed = /Completed At:\s*([^\n]+)/.exec(content);
  if (!created || !completed) return undefined;
  const start = Date.parse(created[1] ?? "");
  const end = Date.parse(completed[1] ?? "");
  if (!Number.isFinite(start) || !Number.isFinite(end)) return undefined;
  const delta = end - start;
  return delta > 0 ? delta : undefined;
}

function decodeAgyArgValue(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (trimmed.length < 2) return value;
  const first = trimmed[0];
  const looksLikeJson =
    first === '"' ||
    first === "{" ||
    first === "[" ||
    first === "-" ||
    (first !== undefined && /[0-9tfn]/i.test(first));
  if (!looksLikeJson) return value;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return value;
  }
}

function decodeAgyArgs(rawArgs: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!rawArgs) return {};
  const decoded: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rawArgs)) {
    decoded[key] = decodeAgyArgValue(value);
  }
  return decoded;
}

function isUsableCwd(candidate: string): boolean {
  return candidate.startsWith("/") && !candidate.includes("/.gemini/");
}

function fileUriToPath(uri: string): string {
  if (!uri.startsWith("file://")) {
    return uri.startsWith("/") ? uri : "";
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(uri.slice("file://".length));
  } catch {
    decoded = uri.slice("file://".length);
  }
  if (/^\/[A-Za-z]:[/\\]/.test(decoded)) {
    return decoded.slice(1);
  }
  return decoded;
}

function parseWorkspaceCwd(workspaceUris: unknown): string | undefined {
  if (typeof workspaceUris !== "string" || !workspaceUris.trim()) return undefined;
  let candidates: unknown[];
  try {
    const parsed = JSON.parse(workspaceUris) as unknown;
    candidates = Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    candidates = [workspaceUris];
  }
  for (const item of candidates) {
    if (typeof item !== "string") continue;
    const p = fileUriToPath(item.trim());
    if (p) return p;
  }
  return undefined;
}

function extractConversationId(filePath: string): string {
  const m = /[/\\]brain[/\\]([^/\\]+)[/\\]\.system_generated[/\\]logs[/\\]transcript\.jsonl$/.exec(
    filePath,
  );
  if (m && m[1]) return m[1];
  const parentLogs = dirname(filePath);
  const parentSys = dirname(parentLogs);
  const parentConv = dirname(parentSys);
  const convName = basename(parentConv);
  if (convName && convName !== "." && convName !== "/") return convName;
  return basename(filePath, ".jsonl");
}

function normalizeAgyTool(rawToolName: string): { toolName: string; actionKind: ActionKind } {
  const lower = rawToolName.trim().toLowerCase();
  if (!lower) return { toolName: "unknown", actionKind: "other" };
  if (AGY_EXEC_TOOLS.has(lower)) {
    return { toolName: "bash", actionKind: "exec" };
  }
  if (AGY_MUTATE_EDIT_TOOLS.has(lower)) {
    return { toolName: "edit", actionKind: "file_mutate" };
  }
  if (AGY_MUTATE_WRITE_TOOLS.has(lower)) {
    return { toolName: "write", actionKind: "file_mutate" };
  }
  if (AGY_READ_TOOLS.has(lower)) {
    return { toolName: "read", actionKind: "file_read" };
  }
  if (AGY_SEARCH_TOOLS.has(lower)) {
    return { toolName: "grep", actionKind: "search" };
  }
  return normalizeTool(rawToolName);
}

function resolveMaybeRelative(target: string, baseCwd?: string): string {
  const trimmed = target.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("/") || /^[A-Za-z]:[/\\]/.test(trimmed)) return trimmed;
  if (!baseCwd) return trimmed;
  return join(baseCwd, trimmed);
}

function extractChecksCommands(args: Record<string, unknown>): string | undefined {
  const raw = args.commands;
  if (!Array.isArray(raw)) return undefined;
  const cmds: string[] = [];
  for (const item of raw) {
    if (typeof item === "string" && item.trim()) {
      cmds.push(item.trim());
    } else if (item && typeof item === "object") {
      const c = (item as Record<string, unknown>).command;
      if (typeof c === "string" && c.trim()) {
        cmds.push(c.trim());
      }
    }
  }
  return cmds.length > 0 ? cmds.join(" && ") : undefined;
}

function extractApplyEditsTarget(
  args: Record<string, unknown>,
  fallbackCwd?: string,
): string | undefined {
  const argsCwd = typeof args.cwd === "string" && args.cwd.trim() ? args.cwd.trim() : fallbackCwd;
  const edits = args.edits;
  if (Array.isArray(edits)) {
    for (const item of edits) {
      if (!item || typeof item !== "object") continue;
      const obj = item as Record<string, unknown>;
      const p = obj.path ?? obj.file;
      if (typeof p === "string" && p.trim()) {
        return resolveMaybeRelative(p, argsCwd);
      }
    }
  } else if (typeof edits === "string") {
    const m = /"(?:path|file)"\s*:\s*("(?:[^"\\]|\\.)*")/.exec(edits);
    if (m && m[1]) {
      try {
        const parsed = JSON.parse(m[1]) as unknown;
        if (typeof parsed === "string" && parsed.trim()) {
          return resolveMaybeRelative(parsed, argsCwd);
        }
      } catch {
        // ignore truncated literal
      }
    }
  }
  return undefined;
}

function extractReadSlicesTarget(
  args: Record<string, unknown>,
  fallbackCwd?: string,
): string | undefined {
  const argsCwd = typeof args.cwd === "string" && args.cwd.trim() ? args.cwd.trim() : fallbackCwd;
  if (Array.isArray(args.lineRanges)) {
    for (const item of args.lineRanges) {
      if (typeof item === "string" && item.trim()) {
        const pathPart = item.split(":")[0]?.trim();
        if (pathPart) return resolveMaybeRelative(pathPart, argsCwd);
      }
    }
  }
  if (Array.isArray(args.slices)) {
    for (const item of args.slices) {
      if (item && typeof item === "object") {
        const p = (item as Record<string, unknown>).path;
        if (typeof p === "string" && p.trim()) {
          return resolveMaybeRelative(p, argsCwd);
        }
      }
    }
  }
  if (Array.isArray(args.outlines)) {
    for (const item of args.outlines) {
      if (typeof item === "string" && item.trim()) {
        return resolveMaybeRelative(item, argsCwd);
      }
    }
  }
  if (Array.isArray(args.paths)) {
    for (const item of args.paths) {
      if (typeof item === "string" && item.trim()) {
        return resolveMaybeRelative(item, argsCwd);
      }
    }
  }
  return undefined;
}

function extractBatchSearchTarget(args: Record<string, unknown>): string | undefined {
  if (!Array.isArray(args.queries)) return undefined;
  for (const q of args.queries) {
    if (!q || typeof q !== "object") continue;
    const obj = q as Record<string, unknown>;
    const val = obj.pattern ?? obj.path;
    if (typeof val === "string" && val.trim()) {
      return capString(val.trim(), 512);
    }
  }
  return undefined;
}

function inferCwdFromArgs(args: Record<string, unknown>): string | undefined {
  if (typeof args.cwd === "string" && isUsableCwd(args.cwd.trim())) {
    return args.cwd.trim();
  }
  for (const key of ["Path", "path", "TargetFile", "file_path", "AbsolutePath", "SearchPath"]) {
    const val = args[key];
    if (typeof val === "string" && isUsableCwd(val.trim())) {
      return dirname(val.trim());
    }
  }
  return undefined;
}

function buildAgyToolInvocation(params: {
  sessionId: string;
  turnId: string;
  toolCallId: string;
  seq: number;
  timestamp: number;
  rawToolName: string;
  rawArgs: unknown;
  sessionCwd?: string;
}): { invocation: ToolInvocation; decodedArgs?: Record<string, unknown> } {
  const { toolName, actionKind } = normalizeAgyTool(params.rawToolName);
  const rawObj =
    params.rawArgs && typeof params.rawArgs === "object" && !Array.isArray(params.rawArgs)
      ? (params.rawArgs as Record<string, unknown>)
      : typeof params.rawArgs === "string"
        ? tryParseJsonObj(params.rawArgs)
        : undefined;
  const args = rawObj ? decodeAgyArgs(rawObj) : undefined;
  const baseCwd =
    (typeof args?.cwd === "string" && args.cwd.trim() ? args.cwd.trim() : undefined) ??
    params.sessionCwd;

  let rawCommand: string | undefined;
  let cmdSkeleton: string | undefined;
  let primaryTarget: string | undefined;

  if (actionKind === "exec") {
    const cmdVal =
      args?.CommandLine ??
      args?.command ??
      args?.commandLine ??
      args?.command_line ??
      args?.cmd ??
      args?.script ??
      (args ? extractChecksCommands(args) : undefined) ??
      (typeof params.rawArgs === "string" ? params.rawArgs : undefined);
    if (typeof cmdVal === "string" && cmdVal.trim()) {
      rawCommand = capString(cmdVal.trim(), 8192);
      cmdSkeleton = toCommandSkeleton(rawCommand!);
    }
  } else if (actionKind === "file_read" || actionKind === "file_mutate") {
    const direct =
      args?.Path ??
      args?.path ??
      args?.TargetFile ??
      args?.file_path ??
      args?.filePath ??
      args?.AbsolutePath ??
      args?.target ??
      args?.file ??
      args?.notebook_path;
    if (typeof direct === "string" && direct.trim()) {
      primaryTarget = resolveMaybeRelative(direct, baseCwd);
    } else if (args) {
      primaryTarget =
        extractApplyEditsTarget(args, baseCwd) ??
        extractReadSlicesTarget(args, baseCwd);
    }
  } else if (actionKind === "search") {
    const direct =
      args?.pattern ??
      args?.Pattern ??
      args?.query ??
      args?.Query ??
      args?.path ??
      args?.Path ??
      args?.SearchPath ??
      args?.Url;
    if (typeof direct === "string" && direct.trim()) {
      primaryTarget = capString(direct.trim(), 512);
    } else if (args) {
      primaryTarget = extractBatchSearchTarget(args);
    }
  } else if (actionKind === "mcp") {
    if (typeof args?.server === "string") {
      primaryTarget = args.server;
    } else if (params.rawToolName.toLowerCase().startsWith("mcp__")) {
      const parts = params.rawToolName.split("__");
      primaryTarget = parts[1] ?? params.rawToolName;
    } else if (params.rawToolName.toLowerCase().startsWith("mcp_")) {
      const parts = params.rawToolName.split("_");
      primaryTarget = parts[1] ?? params.rawToolName;
    } else if (typeof args?.tool === "string") {
      primaryTarget = args.tool.split(/[_-]/)[0];
    }
  } else if (actionKind === "skill") {
    if (typeof args?.skill === "string") primaryTarget = args.skill;
    else if (typeof args?.name === "string") primaryTarget = args.name;
  } else if (toolName === "subagent") {
    if (typeof args?.Role === "string" && args.Role.trim()) {
      primaryTarget = args.Role.trim();
    } else if (typeof args?.TypeName === "string" && args.TypeName.trim()) {
      primaryTarget = args.TypeName.trim();
    }
  }

  let argsJson: string | undefined;
  const toSerialize = args ?? params.rawArgs;
  if (toSerialize != null) {
    try {
      const serialized =
        typeof toSerialize === "string" ? toSerialize : JSON.stringify(toSerialize);
      argsJson = capString(serialized, 4096);
    } catch {
      // ignore non-serializable
    }
  }

  return {
    invocation: {
      invocationId: `${params.sessionId}:${params.toolCallId}`,
      sessionId: params.sessionId,
      turnId: params.turnId,
      seq: params.seq,
      timestamp: params.timestamp,
      toolName,
      rawToolName: params.rawToolName,
      actionKind,
      rawCommand,
      cmdSkeleton,
      primaryTarget,
      argsJson,
      isError: -1,
    },
    decodedArgs: args,
  };
}

function toFiniteNonNegInt(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return Math.floor(value);
  }
  return 0;
}

function toAgyTokens(entry: Record<string, unknown>): TokenAmount {
  return {
    burn: {
      input: toFiniteNonNegInt(entry.input_tokens),
      output: toFiniteNonNegInt(entry.output_tokens),
    },
    cache: {
      read: toFiniteNonNegInt(entry.cache_read_tokens),
      write: toFiniteNonNegInt(entry.cache_write_tokens),
    },
  };
}

export class AntigravityTraceSource implements TraceSource {
  readonly agent: AgentKind = "antigravity" as const;
  private readonly rootDir: string;
  private dbMetaCache: Map<string, AgyConversationMeta> | null = null;

  constructor(options: AntigravitySourceOptions = {}) {
    this.rootDir = options.rootDir ?? join(homedir(), ".gemini", "antigravity");
  }

  private loadConversationMetaMap(): Map<string, AgyConversationMeta> {
    if (this.dbMetaCache) return this.dbMetaCache;
    const map = new Map<string, AgyConversationMeta>();
    const dbPath = join(this.rootDir, "conversation_summaries.db");
    if (!existsSync(dbPath)) {
      this.dbMetaCache = map;
      return map;
    }

    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      const tableCols = db
        .prepare(`PRAGMA table_info(conversation_summaries)`)
        .all() as Array<{ name: string }>;
      const colNames = new Set(tableCols.map((c) => c.name));
      const selectCols = ["conversation_id", "title", "workspace_uris"];
      const hasParentCol = colNames.has("parent_conversation_id");
      const hasSubagentTypeCol = colNames.has("subagent_type");
      const hasRoleCol = colNames.has("role");
      const hasAgentNameCol = colNames.has("agent_name");
      if (hasParentCol) selectCols.push("parent_conversation_id");
      if (hasSubagentTypeCol) selectCols.push("subagent_type");
      if (hasRoleCol) selectCols.push("role");
      if (hasAgentNameCol) selectCols.push("agent_name");

      const rows = db
        .prepare(`SELECT ${selectCols.join(", ")} FROM conversation_summaries`)
        .all() as Array<Record<string, unknown>>;
      for (const row of rows) {
        const cid =
          typeof row.conversation_id === "string" ? row.conversation_id.trim() : "";
        if (!cid) continue;
        const cwd = parseWorkspaceCwd(row.workspace_uris);
        const rawTitle = typeof row.title === "string" ? row.title.trim() : "";
        const rawParent =
          hasParentCol && typeof row.parent_conversation_id === "string"
            ? row.parent_conversation_id.trim()
            : "";
        const rawSubType =
          (hasSubagentTypeCol && typeof row.subagent_type === "string"
            ? row.subagent_type.trim()
            : "") ||
          (hasRoleCol && typeof row.role === "string" ? row.role.trim() : "") ||
          (hasAgentNameCol && typeof row.agent_name === "string"
            ? row.agent_name.trim()
            : "");
        const subagentType = rawSubType || (rawParent ? "subagent" : "");
        map.set(cid, {
          ...(cwd ? { cwd } : {}),
          ...(rawTitle ? { title: rawTitle } : {}),
          ...(rawParent ? { parentConversationId: rawParent } : {}),
          ...(subagentType ? { subagentType } : {}),
        });
      }
    } catch {
      // 只读元数据缺失/锁表/结构变更一律优雅降级
    } finally {
      try {
        db?.close();
      } catch {
        // ignore close error
      }
    }

    this.dbMetaCache = map;
    return map;
  }

  async discoverFiles(lookbackSinceMs?: number): Promise<SourceFileEntry[]> {
    const brainDir = join(this.rootDir, "brain");
    if (!existsSync(brainDir)) return [];

    let entries;
    try {
      entries = readdirSync(brainDir, { withFileTypes: true });
    } catch {
      return [];
    }

    const results: SourceFileEntry[] = [];
    for (const dirent of entries) {
      if (!dirent.isDirectory()) continue;
      const transcriptPath = join(
        brainDir,
        dirent.name,
        ".system_generated",
        "logs",
        "transcript.jsonl",
      );
      let st;
      try {
        st = statSync(transcriptPath);
      } catch {
        continue;
      }
      if (!st.isFile()) continue;
      if (lookbackSinceMs != null && st.mtimeMs < lookbackSinceMs) {
        continue;
      }
      results.push({
        filePath: transcriptPath,
        agent: "antigravity",
        fileSize: st.size,
        mtimeMs: Math.floor(st.mtimeMs),
      });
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

    const conversationId = extractConversationId(entry.filePath);
    const sessionId = resume?.sessionId ?? `antigravity:${conversationId}`;
    const dbMeta = this.loadConversationMetaMap().get(conversationId);

    let cwd = resume?.cwd ?? dbMeta?.cwd;
    let projectKey = resume?.projectKey ?? (cwd ? deriveProjectKey(cwd) : undefined);
    let title: string | undefined = dbMeta?.title;
    let startedAt: number | undefined;
    let lastActiveAt = 0;

    let turnSeq = resume?.nextTurnSeq ?? 0;
    let invSeq = resume?.nextInvocationSeq ?? 0;
    let currentModel = resume?.lastModel;

    const turns: TraceTurn[] = [];
    const invocations: ToolInvocation[] = [];
    const pendingQueue: Array<{ callId: string; inv: ToolInvocation }> = [];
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

      const ts = parseTimestamp(d.created_at ?? d.timestamp, entry.mtimeMs);
      if (startedAt == null) startedAt = ts;
      if (ts > lastActiveAt) lastActiveAt = ts;

      const type = typeof d.type === "string" ? d.type : "";
      const stepTag = typeof d.step_index === "number" ? `s${d.step_index}` : "sx";

      if (type === "SYSTEM_MESSAGE") {
        if (!cwd && typeof d.content === "string") {
          const m = /Workspace:\s*(\/[^\s"'<>\n]+)/.exec(d.content);
          if (m && m[1] && isUsableCwd(m[1])) {
            cwd = m[1];
            projectKey = deriveProjectKey(cwd);
          }
        }
        continue;
      }

      if (type === "USER_INPUT") {
        const rawContent =
          typeof d.content === "string" ? d.content : extractTextContent(d.content);
        const text = cleanAgyUserContent(rawContent);
        const cleaned = text.replace(/\s+/g, " ").trim();
        if (
          !cleaned ||
          /^\/compact$/i.test(cleaned) ||
          /^<(?:SYSTEM_MESSAGE|CONTEXT_SUMMARY|ADDITIONAL_METADATA)\b/i.test(cleaned)
        ) {
          continue;
        }

        if (!title && !cleaned.startsWith("/") && cleaned.length >= 4) {
          title = capString(cleaned.replace(/\*\*/g, "").replace(/`/g, ""), 80);
        }

        const seq = turnSeq++;
        turns.push({
          turnId: `${sessionId}:${stepTag}_u_${seq}`,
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

      if (type === "PLANNER_RESPONSE") {
        const model =
          typeof d.model === "string" && d.model.trim() ? d.model.trim() : currentModel;
        if (model) currentModel = model;

        const rawText =
          typeof d.content === "string" ? d.content.trim() : extractTextContent(d.content);
        const toolCalls = Array.isArray(d.tool_calls) ? d.tool_calls : [];
        const tokens = toAgyTokens(d);

        if (
          !rawText &&
          toolCalls.length === 0 &&
          tokens.burn.input === 0 &&
          tokens.burn.output === 0 &&
          tokens.cache.read === 0
        ) {
          continue;
        }

        const seq = turnSeq++;
        const turnId = `${sessionId}:${stepTag}_a_${seq}`;
        const stopReason =
          typeof d.stop_reason === "string"
            ? d.stop_reason
            : toolCalls.length > 0
              ? "tool_use"
              : "stop";

        turns.push({
          turnId,
          sessionId,
          seq,
          role: "assistant",
          timestamp: ts,
          model,
          provider: "google",
          textContent: rawText || undefined,
          stopReason,
          tokens,
          rawByteOffset: byteOffset,
        });

        for (const rawCall of toolCalls) {
          if (!rawCall || typeof rawCall !== "object") continue;
          const c = rawCall as Record<string, unknown>;
          const rawToolName = typeof c.name === "string" ? c.name : "unknown";
          const iSeq = invSeq++;
          const explicitCallId =
            typeof c.id === "string" && c.id
              ? c.id
              : typeof c.call_id === "string" && c.call_id
                ? c.call_id
                : typeof c.tool_call_id === "string" && c.tool_call_id
                  ? c.tool_call_id
                  : undefined;
          const callId = explicitCallId ?? `${stepTag}_${iSeq}`;

          const { invocation, decodedArgs } = buildAgyToolInvocation({
            sessionId,
            turnId,
            toolCallId: callId,
            seq: iSeq,
            timestamp: ts,
            rawToolName,
            rawArgs: c.args ?? c.arguments ?? c.input,
            sessionCwd: cwd,
          });

          if (!cwd && decodedArgs) {
            const inferred = inferCwdFromArgs(decodedArgs);
            if (inferred) {
              cwd = inferred;
              projectKey = deriveProjectKey(cwd);
            }
          }

          invocations.push(invocation);
          pendingQueue.push({ callId, inv: invocation });
          pendingByCallId.set(callId, invocation);
        }
        continue;
      }

      if (type === "GENERIC" || type === "TOOL_RESPONSE") {
        const content =
          typeof d.content === "string" ? d.content : extractTextContent(d.content);
        const errorField = typeof d.error === "string" ? d.error : "";
        const status = typeof d.status === "string" ? d.status : "";

        let exitCode: number | undefined =
          typeof d.exit_code === "number"
            ? d.exit_code
            : typeof d.exitCode === "number"
              ? d.exitCode
              : undefined;
        if (exitCode == null && content) {
          const m = /Command exited with code (-?\d+)/i.exec(content);
          if (m && m[1]) {
            const n = Number(m[1]);
            if (Number.isFinite(n)) exitCode = n;
          } else {
            exitCode = extractExitCodeFromText(content);
          }
        }

        const isError =
          Boolean(d.is_error ?? d.isError) ||
          status === "ERROR" ||
          status === "FAILED" ||
          errorField.length > 0 ||
          (exitCode != null && exitCode !== 0);

        const durationMs =
          typeof d.duration_ms === "number"
            ? d.duration_ms
            : parseAgyOutputDuration(content);

        const rawErrorText = errorField || stripAgyOutputNoise(content);
        const resultBytes = Buffer.byteLength(content || errorField, "utf8");

        const explicitCallId =
          typeof d.tool_call_id === "string" && d.tool_call_id
            ? d.tool_call_id
            : typeof d.call_id === "string" && d.call_id
              ? d.call_id
              : typeof d.id === "string" && d.id
                ? d.id
                : undefined;

        let matchedInv: ToolInvocation | undefined;
        if (explicitCallId && pendingByCallId.has(explicitCallId)) {
          matchedInv = pendingByCallId.get(explicitCallId);
          pendingByCallId.delete(explicitCallId);
          const qIdx = pendingQueue.findIndex((p) => p.callId === explicitCallId);
          if (qIdx !== -1) pendingQueue.splice(qIdx, 1);
        } else if (!explicitCallId && pendingQueue.length > 0) {
          const head = pendingQueue.shift()!;
          matchedInv = head.inv;
          pendingByCallId.delete(head.callId);
        }

        if (matchedInv) {
          closeToolInvocation(matchedInv, {
            timestamp: ts,
            isError,
            exitCode,
            errorText: isError
              ? rawErrorText || `${matchedInv.toolName} failed`
              : undefined,
            durationMs,
            resultBytes,
          });
        } else if (explicitCallId) {
          pendingResults.push({
            sessionId,
            toolCallId: explicitCallId,
            timestamp: ts,
            isError,
            exitCode,
            errorSnippet: isError ? capString(rawErrorText.trim(), 1024) : undefined,
            durationMs,
            resultBytes,
          });
        }
        continue;
      }

      if (type === "CHECKPOINT") {
        const tokens = toAgyTokens(d);
        const text =
          typeof d.content === "string" ? d.content : extractTextContent(d.content);
        const seq = turnSeq++;
        turns.push({
          turnId: `${sessionId}:${stepTag}_compaction_${seq}`,
          sessionId,
          seq,
          role: "compaction",
          timestamp: ts,
          textContent: text || undefined,
          tokens,
          rawByteOffset: byteOffset,
        });
      }
    }

    const parentSessionId = dbMeta?.parentConversationId
      ? dbMeta.parentConversationId.startsWith("antigravity:")
        ? dbMeta.parentConversationId
        : `antigravity:${dbMeta.parentConversationId}`
      : undefined;

    return {
      session: {
        sessionId,
        agent: "antigravity",
        filePath: entry.filePath,
        cwd,
        projectKey,
        title,
        parentSessionId,
        subagentType: dbMeta?.subagentType,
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
