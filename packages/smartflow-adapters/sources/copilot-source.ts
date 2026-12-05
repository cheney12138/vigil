/**
 * Driven Adapter · GitHub Copilot CLI (`copilot`) 会话数据源（~/.copilot/session-state/<id>/events.jsonl）
 *
 * 支持：
 * - `$COPILOT_HOME/session-state` 或 `~/.copilot/session-state`（支持 `rootDir` 注入，目录不存在时安静返回空列表）
 * - `session.start`（`sessionId`, `cwd`, `model`）与 `session.model_change`
 * - `user.message` / `assistant.message`（文本、usage 四口径 token、内嵌 `toolRequests`）
 * - `tool.execution_start` / `tool.execution_complete`（含 `isError`, `resultBytes`, `durationMs` 与跨批配对）
 * - `session.compaction_*`（生成 `compaction` 轮次）
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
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

export interface CopilotSourceOptions {
  rootDir?: string;
  copilotRoot?: string;
  sessionStateDir?: string;
}

const MAX_WALK_DEPTH = 4;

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

function normalizeEventType(rawType: string): string {
  return rawType.trim().toLowerCase().replace(/\//gu, ".");
}

function inferCopilotSessionIdFromPath(filePath: string): string {
  const baseName = basename(filePath);
  const stem = baseName.toLowerCase().endsWith(".jsonl")
    ? baseName.slice(0, -".jsonl".length)
    : baseName;
  if (stem.length > 0 && stem.toLowerCase() !== "events") {
    return stem;
  }
  const parentDir = basename(dirname(filePath));
  if (
    parentDir.length > 0 &&
    parentDir !== "." &&
    parentDir !== "/" &&
    parentDir !== "session-state"
  ) {
    return parentDir;
  }
  return stem.length > 0 ? stem : "unknown-copilot-session";
}

function pickCopilotCwd(obj?: Record<string, unknown>): string | undefined {
  if (!obj) return undefined;
  const ctx = asObj(obj.context) ?? asObj(obj.workspace);
  for (const src of ctx ? [ctx, obj] : [obj]) {
    const val =
      nonEmptyStr(src.cwd) ??
      nonEmptyStr(src.workspace) ??
      nonEmptyStr(src.projectDir) ??
      nonEmptyStr(src.project_dir) ??
      nonEmptyStr(src.workingDirectory) ??
      nonEmptyStr(src.working_directory);
    if (val) return val;
  }
  return undefined;
}

function extractCopilotPromptText(
  data: Record<string, unknown>,
  root: Record<string, unknown>,
): string {
  for (const source of [data, root]) {
    for (const key of [
      "content",
      "transformedContent",
      "prompt",
      "text",
      "userMessage",
      "user_message",
    ]) {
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

function toCopilotTokens(usage?: Record<string, unknown>): TokenAmount {
  if (!usage) return emptyTokenAmount();
  const rawInput = toFiniteNonNeg(
    usage.inputTokens ?? usage.input_tokens ?? usage.promptTokens ?? usage.prompt_tokens,
  );
  const cacheRead = toFiniteNonNeg(
    usage.cacheReadTokens ??
      usage.cache_read_tokens ??
      usage.cacheReadInputTokens ??
      usage.cache_read_input_tokens ??
      usage.cached_tokens,
  );
  const cacheWrite = toFiniteNonNeg(
    usage.cacheWriteTokens ??
      usage.cache_write_tokens ??
      usage.cache_creation_input_tokens,
  );
  const output = toFiniteNonNeg(
    usage.outputTokens ??
      usage.output_tokens ??
      usage.completionTokens ??
      usage.completion_tokens,
  );

  const reasoningRaw = usage.reasoningTokens ?? usage.reasoning_tokens;
  const reasoning =
    typeof reasoningRaw === "number" && Number.isFinite(reasoningRaw) && reasoningRaw >= 0
      ? reasoningRaw
      : undefined;

  const isPromptTotal =
    (usage.promptTokens != null || usage.prompt_tokens != null || usage.cached_tokens != null) &&
    usage.inputTokens == null &&
    usage.input_tokens == null;
  const burnInput = isPromptTotal ? Math.max(0, rawInput - cacheRead) : rawInput;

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

function parseCopilotArgs(raw: unknown): unknown {
  if (typeof raw === "string") {
    return tryParseJsonObj(raw) ?? raw;
  }
  return raw;
}

function resolveCopilotSessionStateDir(options: CopilotSourceOptions): string {
  if (options.sessionStateDir) return options.sessionStateDir;
  if (options.rootDir) return options.rootDir;
  if (options.copilotRoot) return join(options.copilotRoot, "session-state");
  const envHome = process.env.COPILOT_HOME?.trim();
  const base = envHome && envHome.length > 0 ? envHome : join(homedir(), ".copilot");
  return join(base, "session-state");
}

export class CopilotTraceSource implements TraceSource {
  readonly agent: AgentKind = "copilot";
  private readonly sessionStateDir: string;

  constructor(options: CopilotSourceOptions = {}) {
    this.sessionStateDir = resolveCopilotSessionStateDir(options);
  }

  async discoverFiles(lookbackSinceMs?: number): Promise<SourceFileEntry[]> {
    if (!existsSync(this.sessionStateDir)) return [];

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
        if (!st.isFile() || name.toLowerCase() !== "events.jsonl") continue;
        if (lookbackSinceMs != null && st.mtimeMs < lookbackSinceMs) continue;
        out.push({
          filePath: full,
          agent: "copilot",
          fileSize: st.size,
          mtimeMs: Math.floor(st.mtimeMs),
        });
      }
    };

    walk(this.sessionStateDir, 0);
    return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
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

    let rawSessionId = resume?.sessionId?.startsWith("copilot:")
      ? resume.sessionId.slice("copilot:".length)
      : inferCopilotSessionIdFromPath(entry.filePath);
    let sessionId = resume?.sessionId ?? `copilot:${rawSessionId}`;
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

    const turns: TraceTurn[] = [];
    const invocations: ToolInvocation[] = [];
    const pendingByCallId = new Map<string, ToolInvocation>();
    const pendingResults: Array<ToolResultEvent & { sessionId: string }> = [];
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
        provider: "github-copilot",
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
      const callId = rawCallId ?? `copilot_call_${invSeq}`;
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
      if (!rawType) continue;
      const typeNorm = normalizeEventType(rawType);
      const data = asObj(d.data) ?? asObj(d.payload) ?? d;

      const ts = parseTimestamp(
        d.timestamp ??
          d.time ??
          d.ts ??
          d.createdAt ??
          d.created_at ??
          data.startTime ??
          data.start_time ??
          data.timestamp ??
          data.time ??
          data.ts,
        lastActiveAt || entry.mtimeMs,
      );
      if (startedAt == null) startedAt = ts;
      if (ts > lastActiveAt) lastActiveAt = ts;

      if (!cwd) {
        const eventCwd = pickCopilotCwd(data) ?? pickCopilotCwd(d);
        if (eventCwd) {
          cwd = eventCwd;
          projectKey = deriveProjectKey(cwd);
        }
      }
      if (!gitBranch) {
        const ctx = asObj(data.context) ?? asObj(data.workspace);
        const branch =
          nonEmptyStr(ctx?.branch) ??
          nonEmptyStr(data.gitBranch) ??
          nonEmptyStr(data.branch) ??
          nonEmptyStr(d.gitBranch);
        if (branch) gitBranch = branch;
      }
      if (!defaultModel) {
        const m =
          nonEmptyStr(data.selectedModel) ??
          nonEmptyStr(data.selected_model) ??
          nonEmptyStr(data.model) ??
          nonEmptyStr(d.model);
        if (m) defaultModel = m;
      }

      if (typeNorm === "session.start" || typeNorm === "session_start") {
        const sid =
          nonEmptyStr(data.sessionId) ??
          nonEmptyStr(data.session_id) ??
          nonEmptyStr(d.sessionId) ??
          nonEmptyStr(d.session_id) ??
          nonEmptyStr(data.id);
        if (
          sid &&
          !resume?.sessionId &&
          turns.length === 0 &&
          invocations.length === 0
        ) {
          rawSessionId = sid;
          sessionId = `copilot:${rawSessionId}`;
        }
        const parentId =
          nonEmptyStr(data.parentSessionId) ??
          nonEmptyStr(data.parent_session_id) ??
          nonEmptyStr(d.parentSessionId) ??
          nonEmptyStr(d.parent_session_id);
        if (parentId && !rawParentId) rawParentId = parentId;

        const explicitSub =
          nonEmptyStr(data.subagentType) ??
          nonEmptyStr(data.subagent_type) ??
          nonEmptyStr(data.agentType) ??
          nonEmptyStr(d.subagentType);
        if (explicitSub && !subagentType) subagentType = explicitSub;

        const startModel =
          nonEmptyStr(data.selectedModel) ??
          nonEmptyStr(data.selected_model) ??
          nonEmptyStr(data.model) ??
          nonEmptyStr(d.model);
        if (startModel) defaultModel = startModel;
        continue;
      }

      if (typeNorm === "session.model_change" || typeNorm === "session_model_change") {
        const newModel =
          nonEmptyStr(data.newModel) ??
          nonEmptyStr(data.new_model) ??
          nonEmptyStr(data.model);
        if (newModel) defaultModel = newModel;
        continue;
      }

      if (typeNorm === "user.message" || typeNorm === "user_message") {
        const promptText = extractCopilotPromptText(data, d);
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

      if (typeNorm === "assistant.message" || typeNorm === "assistant_message") {
        const messageObj = asObj(data.message);
        const rawContent =
          data.content ?? messageObj?.content ?? data.text ?? d.content ?? d.text;
        const text =
          nonEmptyStr(data.text) ??
          nonEmptyStr(extractTextContent(rawContent)) ??
          nonEmptyStr(messageObj?.text) ??
          "";
        const usageObj =
          asObj(data.usage) ?? asObj(messageObj?.usage) ?? asObj(d.usage) ?? data;
        const tokens = toCopilotTokens(usageObj);
        const model =
          nonEmptyStr(data.model) ??
          nonEmptyStr(messageObj?.model) ??
          nonEmptyStr(d.model) ??
          defaultModel;
        const provider =
          nonEmptyStr(data.provider) ?? nonEmptyStr(d.provider) ?? "github-copilot";
        const stopReason =
          nonEmptyStr(data.stopReason) ??
          nonEmptyStr(data.stop_reason) ??
          nonEmptyStr(data.finishReason) ??
          nonEmptyStr(data.finish_reason) ??
          nonEmptyStr(messageObj?.stop_reason) ??
          nonEmptyStr(d.stopReason);

        const embeddedCalls =
          (Array.isArray(data.toolRequests) ? data.toolRequests : undefined) ??
          (Array.isArray(data.tool_requests) ? data.tool_requests : undefined) ??
          (Array.isArray(data.toolCalls) ? data.toolCalls : undefined) ??
          (Array.isArray(data.tool_calls) ? data.tool_calls : undefined) ??
          (Array.isArray(messageObj?.tool_calls) ? messageObj?.tool_calls : undefined) ??
          (Array.isArray(d.toolRequests) ? d.toolRequests : undefined) ??
          (Array.isArray(d.tool_calls) ? d.tool_calls : undefined);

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
              nonEmptyStr(callObj.toolCallId) ??
              nonEmptyStr(callObj.tool_call_id) ??
              nonEmptyStr(callObj.id) ??
              nonEmptyStr(callObj.callId);
            const toolName =
              nonEmptyStr(callObj.name) ??
              nonEmptyStr(callObj.toolName) ??
              nonEmptyStr(callObj.tool_name) ??
              nonEmptyStr(callObj.tool) ??
              nonEmptyStr(fnObj?.name) ??
              "unknown";
            const rawArgs =
              callObj.arguments ??
              callObj.toolArgs ??
              callObj.args ??
              callObj.input ??
              fnObj?.arguments;
            emitInvocation(
              ts,
              byteOffset,
              rawId,
              toolName,
              parseCopilotArgs(rawArgs),
              targetTurn,
            );
          }
        }
        continue;
      }

      if (
        typeNorm === "tool.execution_start" ||
        typeNorm === "tool_execution_start" ||
        typeNorm === "tool.call" ||
        typeNorm === "tool_call"
      ) {
        const fnObj = asObj(data.function);
        const rawCallId =
          nonEmptyStr(data.toolCallId) ??
          nonEmptyStr(data.tool_call_id) ??
          nonEmptyStr(data.callId) ??
          nonEmptyStr(data.call_id) ??
          nonEmptyStr(data.id) ??
          nonEmptyStr(d.toolCallId) ??
          nonEmptyStr(d.tool_call_id) ??
          nonEmptyStr(d.callId);
        const rawToolName =
          nonEmptyStr(data.toolName) ??
          nonEmptyStr(data.tool_name) ??
          nonEmptyStr(data.name) ??
          nonEmptyStr(data.tool) ??
          nonEmptyStr(fnObj?.name) ??
          nonEmptyStr(d.toolName) ??
          nonEmptyStr(d.tool_name) ??
          nonEmptyStr(d.name) ??
          nonEmptyStr(d.tool) ??
          "unknown";
        const rawArgs =
          data.toolArgs ??
          data.tool_args ??
          data.arguments ??
          data.args ??
          data.input ??
          fnObj?.arguments ??
          d.toolArgs ??
          d.tool_args ??
          d.arguments ??
          d.input;
        emitInvocation(ts, byteOffset, rawCallId, rawToolName, parseCopilotArgs(rawArgs));
        continue;
      }

      if (
        typeNorm === "tool.execution_complete" ||
        typeNorm === "tool_execution_complete" ||
        typeNorm === "tool.result" ||
        typeNorm === "tool_result"
      ) {
        const callId =
          nonEmptyStr(data.toolCallId) ??
          nonEmptyStr(data.tool_call_id) ??
          nonEmptyStr(data.callId) ??
          nonEmptyStr(data.call_id) ??
          nonEmptyStr(data.id) ??
          nonEmptyStr(d.toolCallId) ??
          nonEmptyStr(d.tool_call_id) ??
          nonEmptyStr(d.callId) ??
          "";
        if (!callId) continue;

        const rawError = data.error ?? d.error;
        const errorObj = asObj(rawError);
        const errorText =
          nonEmptyStr(rawError) ??
          nonEmptyStr(errorObj?.message) ??
          nonEmptyStr(extractTextContent(rawError));
        const stderr = nonEmptyStr(data.stderr) ?? nonEmptyStr(d.stderr);
        const statusLower = (nonEmptyStr(data.status) ?? nonEmptyStr(d.status))?.toLowerCase();
        const isError =
          data.success === false ||
          d.success === false ||
          data.isError === true ||
          data.is_error === true ||
          d.isError === true ||
          d.is_error === true ||
          data.ok === false ||
          d.ok === false ||
          statusLower === "error" ||
          statusLower === "failed" ||
          statusLower === "failure" ||
          errorText !== undefined;

        const outputRaw =
          data.result ??
          data.output ??
          data.content ??
          data.stdout ??
          d.toolResult ??
          d.tool_result ??
          d.result ??
          d.output;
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
                : typeof data.elapsed_ms === "number"
                  ? data.elapsed_ms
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
        typeNorm === "session.compaction_complete" ||
        typeNorm === "session_compaction_complete" ||
        typeNorm === "session.compact" ||
        typeNorm === "compaction"
      ) {
        const tokensBefore =
          typeof data.tokensBefore === "number"
            ? data.tokensBefore
            : typeof data.preTokens === "number"
              ? data.preTokens
              : typeof data.preCompactionTokens === "number"
                ? data.preCompactionTokens
                : typeof data.tokens_before === "number"
                  ? data.tokens_before
                  : undefined;
        const rawSummary =
          nonEmptyStr(data.summary) ??
          nonEmptyStr(data.summarySnippet) ??
          nonEmptyStr(data.summaryContent) ??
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
      ? rawParentId.startsWith("copilot:")
        ? rawParentId
        : `copilot:${rawParentId}`
      : undefined;
    const resolvedSubagentType =
      subagentType ?? (parentSessionId ? "subagent" : undefined);

    return {
      session: {
        sessionId,
        agent: "copilot",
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
