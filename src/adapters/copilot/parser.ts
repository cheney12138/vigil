// ============================================================================
// GitHub Copilot CLI (`copilot`) Session `events.jsonl` → canonical FactEvent[]
//
// 支持 Copilot CLI `~/.copilot/session-state/<sessionId>/events.jsonl` 事件流：
// - `session.start` / `session_start`（提取 `sessionId`, `cwd`, `model`）
// - `user.message` / `user_message`（`user_prompt` + `thinking`）
// - `assistant.message` / `assistant_message`（`assistant_note` + 可选 usage / toolRequests）
// - `tool.execution_start` / `tool_execution_start`（`action_started`）
// - `tool.execution_complete` / `tool_execution_complete`（`action_finished`）
// - `session.task_complete` / `session.idle` / `session.error` / `session.end`（turn 结束或错误信号）
// - 兼容驼峰与下划线字段；未知事件类型安全跳过；支持 `CopilotSessionParser` 增量喂入。
// ============================================================================

import path from 'node:path';

import {
  classifyAction as domainClassifyAction,
  normalizeErrorFingerprint as domainNormalizeErrorFingerprint,
} from '../../domain/action-classifier.js';
import {
  analyzeCodeEdit,
  extractVerificationSummary,
} from '../../domain/code-change-analyzer.js';
import type {
  ActionCategory,
  ActionFinishedFact,
  ActionStartedFact,
  AssistantNoteFact,
  CompactionFact,
  FactEvent,
  LifecycleFact,
  PlanStepItem,
  PlanStepStatus,
  PlanUpdatedFact,
  SessionMetaFact,
  UserPromptFact,
} from '../../domain/types.js';
import type { IngestedSessionData } from '../../ports/index.js';

export const COPILOT_AGENT_TYPE = 'copilot';

const ERROR_SUMMARY_LIMIT = 240;
const NOTE_TEXT_LIMIT = 600;
const SUBAGENT_TASK_LIMIT = 120;
const PLAN_STEP_TITLE_LIMIT = 120;
const MAX_PLAN_STEPS = 20;
const MAX_CHANGED_SYMBOLS = 6;

const SHELL_TOOLS: ReadonlySet<string> = new Set([
  'bash',
  'sh',
  'shell',
  'zsh',
  'powershell',
  'pwsh',
  'exec',
  'exec_command',
  'run_command',
  'run_shell_command',
  'shell_command',
  'execute_command',
  'execute_bash',
  'terminal',
]);

const SUBAGENT_TOOLS: ReadonlySet<string> = new Set([
  'agent',
  'task',
  'subagent',
  'spawn_agent',
  'delegate',
]);

const PLAN_TOOLS: ReadonlySet<string> = new Set([
  'todowrite',
  'todo_write',
  'update_plan',
  'update_steps',
  'manage_todo_list',
]);

export interface CopilotParserOptions {
  classifyAction?: (tool: string, args?: Record<string, unknown>) => ActionCategory;
  normalizeErrorFingerprint?: (text: string) => string;
  parentSessionId?: string;
}

export interface CopilotSessionParserConfig extends CopilotParserOptions {
  sourcePath?: string;
}

export interface CopilotFeedResult {
  readonly events: FactEvent[];
  readonly warnings: string[];
}

type JsonObject = Record<string, unknown>;

interface PendingCall {
  readonly tool: string;
  readonly startedAt: number;
}

function asObject(value: unknown): JsonObject | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }
  return value as JsonObject;
}

function asArray(value: unknown): readonly unknown[] | undefined {
  return Array.isArray(value) ? value : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function nonEmptyString(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/gu, ' ').trim();
}

function summarize(text: string, limit: number): string {
  const collapsed = collapseWhitespace(text);
  return collapsed.length <= limit ? collapsed : `${collapsed.slice(0, limit - 1)}…`;
}

function firstLineOf(text: string): string {
  const idx = text.search(/\r?\n/u);
  return idx >= 0 ? text.slice(0, idx) : text;
}

function toEpochMs(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value < 1e12 ? Math.round(value * 1000) : Math.round(value);
  }
  if (typeof value === 'string' && value.length > 0) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function parseJsonObjectMaybe(value: unknown): JsonObject | undefined {
  const direct = asObject(value);
  if (direct !== undefined) return direct;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.startsWith('{')) {
      try {
        return asObject(JSON.parse(trimmed));
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

function extractTextFromContent(content: unknown): string {
  if (content === null || content === undefined) return '';
  if (typeof content === 'string') return content;
  const arr = asArray(content);
  if (arr !== undefined) {
    const parts: string[] = [];
    for (const item of arr) {
      if (typeof item === 'string') {
        if (item.length > 0) parts.push(item);
        continue;
      }
      const obj = asObject(item);
      if (obj === undefined) continue;
      const bType = asString(obj['type']);
      if (bType === 'thinking' || bType === 'reasoning') continue;
      const text =
        asString(obj['text']) ??
        asString(obj['content']) ??
        asString(obj['output']) ??
        asString(obj['value']);
      if (text !== undefined && text.length > 0) parts.push(text);
    }
    return parts.join('\n');
  }
  const obj = asObject(content);
  if (obj !== undefined) {
    const nested =
      obj['detailedContent'] ??
      obj['detailed_content'] ??
      obj['content'] ??
      obj['text'] ??
      obj['stdout'] ??
      obj['output'] ??
      obj['message'];
    if (nested !== undefined && nested !== content) {
      return extractTextFromContent(nested);
    }
  }
  return '';
}

function extractThinkingFromContent(content: unknown): {
  readonly hasThinking: boolean;
  readonly thinkingLength: number;
} {
  const arr = asArray(content);
  if (arr === undefined) return { hasThinking: false, thinkingLength: 0 };
  let hasThinking = false;
  let thinkingLength = 0;
  for (const item of arr) {
    const obj = asObject(item);
    if (obj === undefined) continue;
    const bType = asString(obj['type']);
    if (bType === 'thinking' || bType === 'reasoning') {
      hasThinking = true;
      const t = asString(obj['thinking']) ?? asString(obj['reasoning']) ?? asString(obj['text']) ?? '';
      thinkingLength += t.trim().length;
    }
  }
  return { hasThinking, thinkingLength };
}

function pickTargetPath(input: JsonObject, extra?: JsonObject): string | undefined {
  for (const source of [input, extra]) {
    if (source === undefined) continue;
    for (const key of [
      'file_path',
      'filePath',
      'path',
      'targetPath',
      'target_path',
      'target_file',
      'targetFile',
      'notebook_path',
      'file',
    ]) {
      const val = nonEmptyString(asString(source[key]));
      if (val !== undefined) return val;
    }
  }
  return undefined;
}

function pickReadRange(input: JsonObject): string | undefined {
  const viewRange = asArray(input['view_range'] ?? input['viewRange']);
  if (viewRange !== undefined && viewRange.length >= 2) {
    const start = asNumber(viewRange[0]);
    const end = asNumber(viewRange[1]);
    if (start !== undefined && end !== undefined && end >= start) {
      return `L${start}-${end}`;
    }
  }
  const offset = asNumber(input['offset'] ?? input['start_line'] ?? input['startLine']);
  const limit = asNumber(input['limit'] ?? input['max_lines'] ?? input['maxLines']);
  const endLine = asNumber(input['end_line'] ?? input['endLine']);
  if (offset !== undefined && endLine !== undefined && endLine >= offset) {
    return `L${offset}-${endLine}`;
  }
  if (offset !== undefined && limit !== undefined) {
    return `L${offset}-${offset + Math.max(limit - 1, 0)}`;
  }
  if (offset !== undefined) return `L${offset}+`;
  if (limit !== undefined) return `L1-${limit}`;
  return undefined;
}

function extractShellCommand(input: JsonObject, extra?: JsonObject): string | undefined {
  for (const source of [input, extra]) {
    if (source === undefined) continue;
    for (const key of ['command', 'cmd', 'commandLine', 'command_line', 'shellCommand', 'shell_command', 'script']) {
      const val = source[key];
      const str = nonEmptyString(asString(val));
      if (str !== undefined) return str;
      const arr = asArray(val);
      if (arr !== undefined && arr.length > 0) {
        const parts = arr
          .map((item) => nonEmptyString(asString(item)))
          .filter((item): item is string => item !== undefined);
        if (parts.length > 0) {
          if (
            parts.length >= 3 &&
            /(?:^|\/)(?:ba|z|da|k|fi)?sh$/iu.test(parts[0]!) &&
            /^-[a-zA-Z]*c$/iu.test(parts[1]!)
          ) {
            return parts.slice(2).join(' ');
          }
          return parts.join(' ');
        }
      }
    }
  }
  return undefined;
}

function analyzeCopilotEditStats(
  toolLower: string,
  input: JsonObject,
):
  | {
      readonly addedLines: number;
      readonly removedLines: number;
      readonly changedSymbols: readonly string[];
    }
  | undefined {
  if (
    toolLower === 'edit' ||
    toolLower === 'edit_file' ||
    toolLower === 'str_replace' ||
    toolLower === 'replace' ||
    toolLower === 'replace_string_in_file'
  ) {
    const oldText =
      asString(input['old_string']) ??
      asString(input['oldString']) ??
      asString(input['oldText']) ??
      asString(input['old_str']);
    const newText =
      asString(input['new_string']) ??
      asString(input['newString']) ??
      asString(input['newText']) ??
      asString(input['new_str']) ??
      asString(input['replacement']);
    if (oldText === undefined && newText === undefined) return undefined;
    return analyzeCodeEdit(oldText, newText);
  }
  if (toolLower === 'multiedit' || toolLower === 'multi_edit' || toolLower === 'apply_edits') {
    const edits = asArray(input['edits']) ?? asArray(input['hunks']);
    if (edits === undefined || edits.length === 0) return undefined;
    let addedLines = 0;
    let removedLines = 0;
    const symbols: string[] = [];
    let matched = false;
    for (const rawEdit of edits) {
      const hunk = asObject(rawEdit);
      if (hunk === undefined) continue;
      const oldText =
        asString(hunk['old_string']) ??
        asString(hunk['oldString']) ??
        asString(hunk['oldText']) ??
        asString(hunk['old_str']) ??
        asString(hunk['target']);
      const newText =
        asString(hunk['new_string']) ??
        asString(hunk['newString']) ??
        asString(hunk['newText']) ??
        asString(hunk['new_str']) ??
        asString(hunk['replacement']);
      if (oldText === undefined && newText === undefined) continue;
      matched = true;
      const part = analyzeCodeEdit(oldText, newText);
      addedLines += part.addedLines;
      removedLines += part.removedLines;
      for (const sym of part.changedSymbols) {
        if (!symbols.includes(sym) && symbols.length < MAX_CHANGED_SYMBOLS) {
          symbols.push(sym);
        }
      }
    }
    return matched ? { addedLines, removedLines, changedSymbols: symbols } : undefined;
  }
  if (
    toolLower === 'write' ||
    toolLower === 'write_file' ||
    toolLower === 'create' ||
    toolLower === 'create_file'
  ) {
    const content = asString(input['content']) ?? asString(input['file_text']) ?? asString(input['fileText']);
    if (content === undefined) return undefined;
    return analyzeCodeEdit(undefined, content);
  }
  return undefined;
}

function mapTodoStatus(raw: string | undefined): PlanStepStatus {
  const normalized = raw?.trim().toLowerCase();
  if (normalized === 'completed' || normalized === 'done') return 'done';
  if (normalized === 'in_progress' || normalized === 'in-progress' || normalized === 'running') {
    return 'in_progress';
  }
  if (normalized === 'skipped') return 'skipped';
  if (normalized === 'failed' || normalized === 'error') return 'failed';
  return 'pending';
}

function extractPlanSteps(input: JsonObject): PlanStepItem[] {
  const rawSteps =
    asArray(input['todos']) ??
    asArray(input['todoList']) ??
    asArray(input['steps']) ??
    asArray(input['plan']);
  if (rawSteps === undefined) return [];
  const steps: PlanStepItem[] = [];
  for (const item of rawSteps) {
    if (steps.length >= MAX_PLAN_STEPS) break;
    const obj = asObject(item);
    if (obj === undefined) continue;
    const title =
      nonEmptyString(asString(obj['content'])) ??
      nonEmptyString(asString(obj['title'])) ??
      nonEmptyString(asString(obj['step'])) ??
      nonEmptyString(asString(obj['task']));
    if (title === undefined) continue;
    steps.push({
      title: summarize(title, PLAN_STEP_TITLE_LIMIT),
      status: mapTodoStatus(asString(obj['status'])),
    });
  }
  return steps;
}

function mapCopilotStopReason(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  if (trimmed === 'end_turn' || trimmed === 'stop_sequence' || trimmed === 'completed') {
    return 'stop';
  }
  if (trimmed === 'max_tokens') return 'length';
  return trimmed;
}

function normalizeEventType(rawType: string): string {
  return rawType.trim().toLowerCase().replace(/\//gu, '.');
}

export function inspectCopilotSourcePath(sourcePath: string | undefined): {
  readonly sessionId: string;
} {
  if (sourcePath === undefined || sourcePath.length === 0 || sourcePath === '<memory>') {
    return { sessionId: 'unknown-copilot-session' };
  }
  const normalized = sourcePath.replace(/\\/gu, '/');
  const baseName = path.posix.basename(normalized);
  const stem = baseName.toLowerCase().endsWith('.jsonl')
    ? baseName.slice(0, -'.jsonl'.length)
    : baseName;
  if (stem.length > 0 && stem.toLowerCase() !== 'events') {
    return { sessionId: stem };
  }
  const parentDir = path.posix.basename(path.posix.dirname(normalized));
  if (
    parentDir.length > 0 &&
    parentDir !== '.' &&
    parentDir !== '/' &&
    parentDir !== 'session-state'
  ) {
    return { sessionId: parentDir };
  }
  return { sessionId: stem.length > 0 ? stem : 'unknown-copilot-session' };
}

interface NormalizedUsageTelemetry {
  readonly outputTokens?: number;
  readonly totalTokens?: number;
  readonly uncachedInputTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
}

/**
 * 归一化多协议（OpenAI/DeepSeek `prompt_tokens` 含缓存 vs Anthropic `input_tokens` 仅未命中）的用量口径，
 * 避免在缺失 `total_tokens` 时把 `cached_tokens` 重复计入 `totalTokens` 并补齐缓存拆分字段。
 */
function normalizeUsageTelemetry(usage: JsonObject | undefined): NormalizedUsageTelemetry {
  if (usage === undefined) return {};

  const promptTokensRaw = asNumber(usage['prompt_tokens'] ?? usage['promptTokens']);
  const inputTokensRaw = asNumber(usage['input_tokens'] ?? usage['inputTokens']);
  const outputTokens = asNumber(
    usage['outputTokens'] ??
      usage['output_tokens'] ??
      usage['completionTokens'] ??
      usage['completion_tokens'],
  );

  const promptDetails =
    asObject(usage['prompt_tokens_details']) ?? asObject(usage['promptTokensDetails']);
  const inputDetails =
    asObject(usage['input_tokens_details']) ?? asObject(usage['inputTokensDetails']);

  const openaiCacheReadRaw = asNumber(
    usage['prompt_cache_hit_tokens'] ??
      usage['promptCacheHitTokens'] ??
      usage['cached_tokens'] ??
      usage['cachedTokens'] ??
      promptDetails?.['cached_tokens'] ??
      promptDetails?.['cachedTokens'] ??
      inputDetails?.['cached_tokens'] ??
      inputDetails?.['cachedTokens'],
  );
  const anthropicCacheReadRaw = asNumber(
    usage['cache_read_input_tokens'] ??
      usage['cacheReadInputTokens'] ??
      usage['cache_read_tokens'] ??
      usage['cacheReadTokens'],
  );
  const cacheWriteRaw = asNumber(
    usage['cache_creation_input_tokens'] ??
      usage['cacheCreationInputTokens'] ??
      usage['cache_write_tokens'] ??
      usage['cacheWriteTokens'],
  );
  const promptCacheMissRaw = asNumber(
    usage['prompt_cache_miss_tokens'] ?? usage['promptCacheMissTokens'],
  );
  const explicitTotal = asNumber(usage['totalTokens'] ?? usage['total_tokens']);

  const cacheReadRaw = openaiCacheReadRaw ?? anthropicCacheReadRaw;
  const hasCacheTelemetry =
    cacheReadRaw !== undefined ||
    cacheWriteRaw !== undefined ||
    promptCacheMissRaw !== undefined;
  const rawPrompt = promptTokensRaw ?? inputTokensRaw;

  const isInclusivePrompt =
    promptTokensRaw !== undefined ||
    openaiCacheReadRaw !== undefined ||
    promptCacheMissRaw !== undefined ||
    (inputTokensRaw !== undefined &&
      anthropicCacheReadRaw !== undefined &&
      anthropicCacheReadRaw > 0 &&
      explicitTotal !== undefined &&
      Math.round(inputTokensRaw + (cacheWriteRaw ?? 0) + (outputTokens ?? 0)) ===
        Math.round(explicitTotal));

  if (isInclusivePrompt) {
    const totalPrompt =
      rawPrompt !== undefined
        ? Math.max(0, Math.round(rawPrompt))
        : Math.max(0, Math.round((promptCacheMissRaw ?? 0) + (cacheReadRaw ?? 0)));
    const cacheWriteVal = cacheWriteRaw !== undefined ? Math.max(0, Math.round(cacheWriteRaw)) : 0;
    const hasUsage =
      explicitTotal !== undefined ||
      outputTokens !== undefined ||
      totalPrompt > 0 ||
      cacheWriteVal > 0 ||
      (cacheReadRaw ?? 0) > 0;
    const totalTokens =
      explicitTotal ?? (hasUsage ? totalPrompt + cacheWriteVal + (outputTokens ?? 0) : undefined);
    if (!hasCacheTelemetry) {
      return {
        ...(outputTokens !== undefined ? { outputTokens } : {}),
        ...(totalTokens !== undefined ? { totalTokens } : {}),
      };
    }
    const rawCacheRead = Math.max(0, Math.round(cacheReadRaw ?? 0));
    const cacheReadTokens =
      rawPrompt !== undefined ? Math.min(rawCacheRead, totalPrompt) : rawCacheRead;
    const uncachedBase =
      promptCacheMissRaw !== undefined
        ? Math.max(0, Math.round(promptCacheMissRaw))
        : Math.max(0, totalPrompt - cacheReadTokens);
    const uncachedInputTokens = Math.max(0, uncachedBase + cacheWriteVal);
    return {
      ...(outputTokens !== undefined ? { outputTokens } : {}),
      ...(totalTokens !== undefined ? { totalTokens } : {}),
      uncachedInputTokens,
      cacheReadTokens,
      ...(cacheWriteRaw !== undefined ? { cacheWriteTokens: cacheWriteVal } : {}),
    };
  }

  const inputVal = Math.max(0, Math.round(rawPrompt ?? 0));
  const cacheReadVal = Math.max(0, Math.round(cacheReadRaw ?? 0));
  const cacheWriteVal = Math.max(0, Math.round(cacheWriteRaw ?? 0));
  const hasUsage =
    explicitTotal !== undefined ||
    outputTokens !== undefined ||
    inputVal > 0 ||
    cacheReadVal > 0 ||
    cacheWriteVal > 0;
  const totalTokens =
    explicitTotal ??
    (hasUsage ? inputVal + cacheReadVal + cacheWriteVal + (outputTokens ?? 0) : undefined);
  if (!hasCacheTelemetry) {
    return {
      ...(outputTokens !== undefined ? { outputTokens } : {}),
      ...(totalTokens !== undefined ? { totalTokens } : {}),
    };
  }
  return {
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    uncachedInputTokens: Math.max(0, inputVal + cacheWriteVal),
    cacheReadTokens: cacheReadVal,
    ...(cacheWriteRaw !== undefined ? { cacheWriteTokens: cacheWriteVal } : {}),
  };
}

// ============================================================================
// 增量状态机解析器
// ============================================================================

export class CopilotSessionParser {
  private readonly classifyAction: (tool: string, args?: Record<string, unknown>) => ActionCategory;
  private readonly normalizeFingerprint: (text: string) => string;
  private readonly sourcePath: string;

  private sessionId: string;
  private cwd = '';
  private defaultModel: string | undefined;
  private parentSession: string | undefined;
  private subagentType: string | undefined;
  private metaEmitted = false;

  private previousFactId: string | null = null;
  private lastTs = 0;
  private lineCounter = 0;
  private callSeq = 0;
  private static readonly MAX_SEEN_FACT_IDS = 4096;
  private readonly seenFactIds = new Set<string>();
  private readonly seenToolCallIds = new Set<string>();
  private readonly pendingCalls = new Map<string, PendingCall>();

  constructor(config?: CopilotSessionParserConfig) {
    this.classifyAction = config?.classifyAction ?? domainClassifyAction;
    this.normalizeFingerprint = config?.normalizeErrorFingerprint ?? domainNormalizeErrorFingerprint;
    this.sourcePath = config?.sourcePath ?? '<memory>';

    const pathInfo = inspectCopilotSourcePath(this.sourcePath);
    this.sessionId = pathInfo.sessionId;
    this.parentSession = nonEmptyString(config?.parentSessionId);
  }

  get knownSessionId(): string {
    return this.sessionId;
  }

  get knownCwd(): string {
    return this.cwd;
  }

  get knownParentSession(): string | undefined {
    return this.parentSession;
  }

  get knownLineCount(): number {
    return this.lineCounter;
  }

  get lastTimestamp(): number {
    return this.lastTs;
  }

  get isMetaEmitted(): boolean {
    return this.metaEmitted;
  }

  buildSessionMeta(tsOverride?: number): SessionMetaFact {
    this.metaEmitted = true;
    return {
      kind: 'session_meta',
      id: this.uniqueId(`${this.sessionId}:meta`),
      parentId: null,
      ts: tsOverride ?? this.lastTs,
      sessionId: this.sessionId,
      cwd: this.cwd,
      agentType: COPILOT_AGENT_TYPE,
      ...(this.parentSession !== undefined ? { parentSession: this.parentSession } : {}),
      ...(this.subagentType !== undefined ? { subagentType: this.subagentType } : {}),
    };
  }

  feed(content: string): CopilotFeedResult {
    const events: FactEvent[] = [];
    const warnings: string[] = [];

    const pushFact = (fact: FactEvent): void => {
      events.push(fact);
      this.previousFactId = fact.id;
      this.lastTs = Math.max(this.lastTs, fact.ts);
    };

    const ensureMetaBeforeFact = (ts: number): void => {
      if (this.metaEmitted) return;
      pushFact(this.buildSessionMeta(ts));
    };

    const emitToolCall = (
      lineNo: number,
      ts: number,
      rawCallId: string | undefined,
      tool: string,
      input: JsonObject,
      extra?: JsonObject,
    ): boolean => {
      if (rawCallId !== undefined && this.seenToolCallIds.has(rawCallId)) {
        return false;
      }
      if (rawCallId !== undefined) {
        this.seenToolCallIds.add(rawCallId);
      }
      const callId = rawCallId ?? `copilot_call_${++this.callSeq}`;
      const toolLower = tool.trim().toLowerCase();

      ensureMetaBeforeFact(ts);
      this.pendingCalls.set(callId, { tool, startedAt: ts });

      const category = this.classifyAction(tool, input);
      const targetPath = pickTargetPath(input, extra);
      const readRange = pickReadRange(input);
      const editStats = analyzeCopilotEditStats(toolLower, input);
      const isShell = SHELL_TOOLS.has(toolLower);
      const command = isShell ? extractShellCommand(input, extra) : undefined;
      const toolSummary = isShell
        ? nonEmptyString(asString(input['description'] ?? extra?.['description']))
        : undefined;
      const requiresApprovalHint =
        isShell && (input['dangerouslyDisableSandbox'] === true || input['bypassSandbox'] === true);

      const isSubagent = SUBAGENT_TOOLS.has(toolLower);
      const subagentName = isSubagent
        ? nonEmptyString(
            asString(input['agent_type']) ??
              asString(input['agentType']) ??
              asString(input['subagent_type']) ??
              asString(input['subagentType']) ??
              asString(input['name']) ??
              asString(input['agent']),
          ) ?? 'copilot-subagent'
        : undefined;
      const rawSubagentTask = isSubagent
        ? nonEmptyString(
            asString(input['prompt']) ??
              asString(input['task']) ??
              asString(input['description']),
          )
        : undefined;
      const subagentTask =
        rawSubagentTask !== undefined
          ? summarize(firstLineOf(rawSubagentTask), SUBAGENT_TASK_LIMIT)
          : undefined;

      const started: ActionStartedFact = {
        kind: 'action_started',
        id: this.uniqueId(`${this.sessionId}:l${lineNo}:call`),
        parentId: this.previousFactId,
        ts,
        callId,
        tool,
        category,
        ...(targetPath !== undefined ? { targetPath } : {}),
        ...(readRange !== undefined ? { readRange } : {}),
        ...(command !== undefined ? { command } : {}),
        ...(editStats !== undefined
          ? {
              addedLines: editStats.addedLines,
              removedLines: editStats.removedLines,
              ...(editStats.changedSymbols.length > 0
                ? { changedSymbols: editStats.changedSymbols }
                : {}),
            }
          : {}),
        ...(subagentName !== undefined ? { subagentName } : {}),
        ...(subagentTask !== undefined ? { subagentTask } : {}),
        ...(requiresApprovalHint ? { requiresApprovalHint: true } : {}),
        ...(toolSummary !== undefined ? { toolSummary } : {}),
      };
      pushFact(started);

      if (PLAN_TOOLS.has(toolLower)) {
        const steps = extractPlanSteps(input);
        if (steps.length > 0) {
          const planFact: PlanUpdatedFact = {
            kind: 'plan_updated',
            id: this.uniqueId(`${this.sessionId}:l${lineNo}:plan`),
            parentId: this.previousFactId,
            ts,
            steps,
            sourceTool: tool,
          };
          pushFact(planFact);
        }
      }
      return true;
    };

    const lines = content.split(/\r?\n/u);
    if (lines.length > 0 && lines[lines.length - 1] === '') {
      lines.pop();
    }

    for (const rawLine of lines) {
      this.lineCounter += 1;
      const lineNo = this.lineCounter;
      const trimmed = rawLine.trim();
      if (trimmed.length === 0) continue;

      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        warnings.push(`第 ${lineNo} 行 JSON 解析失败，已跳过（${this.sourcePath}）`);
        continue;
      }

      const d = asObject(parsed);
      if (d === undefined) {
        warnings.push(`第 ${lineNo} 行不是 JSON 对象，已跳过（${this.sourcePath}）`);
        continue;
      }

      const rawType = nonEmptyString(asString(d['type']));
      if (rawType === undefined) {
        continue;
      }
      const typeNorm = normalizeEventType(rawType);
      const data = asObject(d['data']) ?? asObject(d['payload']) ?? d;

      const ts = toEpochMs(
        d['timestamp'] ??
          d['time'] ??
          d['ts'] ??
          d['createdAt'] ??
          d['created_at'] ??
          data['startTime'] ??
          data['start_time'] ??
          data['timestamp'] ??
          data['time'] ??
          data['ts'],
        this.lastTs,
      );
      this.lastTs = Math.max(this.lastTs, ts);

      // Refresh cwd / defaultModel opportunistically from any event carrying them
      if (this.cwd.length === 0) {
        const eventCwd = this.pickCwd(data) ?? this.pickCwd(d);
        if (eventCwd !== undefined) {
          this.cwd = eventCwd;
        }
      }
      const maybeModel = nonEmptyString(
        asString(data['selectedModel']) ??
          asString(data['selected_model']) ??
          asString(data['model']) ??
          asString(d['model']),
      );
      if (this.defaultModel === undefined && maybeModel !== undefined) {
        this.defaultModel = maybeModel;
      }

      // 1) session.start / session_start
      if (typeNorm === 'session.start' || typeNorm === 'session_start') {
        const sid = nonEmptyString(
          asString(data['sessionId']) ??
            asString(data['session_id']) ??
            asString(d['sessionId']) ??
            asString(d['session_id']) ??
            asString(data['id']),
        );
        if (sid !== undefined && !this.metaEmitted) {
          this.sessionId = sid;
        }
        const startCwd = this.pickCwd(data) ?? this.pickCwd(d);
        if (startCwd !== undefined && this.cwd.length === 0) {
          this.cwd = startCwd;
        }
        const parentId = nonEmptyString(
          asString(data['parentSessionId']) ??
            asString(data['parent_session_id']) ??
            asString(d['parentSessionId']) ??
            asString(d['parent_session_id']),
        );
        if (parentId !== undefined && this.parentSession === undefined) {
          this.parentSession = parentId;
        }
        if (!this.metaEmitted) {
          pushFact(this.buildSessionMeta(ts));
        }
        continue;
      }

      // 1b) session.model_change / session_model_change
      if (typeNorm === 'session.model_change' || typeNorm === 'session_model_change') {
        const newModel = nonEmptyString(
          asString(data['newModel']) ?? asString(data['new_model']) ?? asString(data['model']),
        );
        if (newModel !== undefined) {
          this.defaultModel = newModel;
        }
        continue;
      }

      // 2) user.message / user_message
      if (typeNorm === 'user.message' || typeNorm === 'user_message') {
        const promptText = this.extractPromptText(data, d);
        if (promptText.length > 0) {
          ensureMetaBeforeFact(ts);
          const prompt: UserPromptFact = {
            kind: 'user_prompt',
            id: this.uniqueId(`${this.sessionId}:l${lineNo}:prompt`),
            parentId: this.previousFactId,
            ts,
            text: promptText,
          };
          pushFact(prompt);

          const thinking: LifecycleFact = {
            kind: 'lifecycle',
            id: this.uniqueId(`${this.sessionId}:l${lineNo}:thinking`),
            parentId: this.previousFactId,
            ts,
            state: 'thinking',
          };
          pushFact(thinking);
        }
        continue;
      }

      // 2b) assistant.turn_start / turn_start
      if (
        typeNorm === 'assistant.turn_start' ||
        typeNorm === 'assistant_turn_start' ||
        typeNorm === 'turn.start' ||
        typeNorm === 'turn_start'
      ) {
        ensureMetaBeforeFact(ts);
        const thinking: LifecycleFact = {
          kind: 'lifecycle',
          id: this.uniqueId(`${this.sessionId}:l${lineNo}:thinking`),
          parentId: this.previousFactId,
          ts,
          state: 'thinking',
        };
        pushFact(thinking);
        continue;
      }

      // 3) tool.execution_start / tool_execution_start
      if (
        typeNorm === 'tool.execution_start' ||
        typeNorm === 'tool_execution_start' ||
        typeNorm === 'tool.call' ||
        typeNorm === 'tool_call'
      ) {
        const rawCallId = nonEmptyString(
          asString(data['toolCallId']) ??
            asString(data['tool_call_id']) ??
            asString(data['callId']) ??
            asString(data['call_id']) ??
            asString(data['id']) ??
            asString(d['toolCallId']) ??
            asString(d['tool_call_id']) ??
            asString(d['callId']),
        );
        const fnObj = asObject(data['function']);
        const tool =
          nonEmptyString(
            asString(data['toolName']) ??
              asString(data['tool_name']) ??
              asString(data['name']) ??
              asString(data['tool']) ??
              asString(fnObj?.['name']) ??
              asString(d['toolName']) ??
              asString(d['tool_name']) ??
              asString(d['name']) ??
              asString(d['tool']),
          ) ?? 'unknown';
        const input =
          parseJsonObjectMaybe(data['toolArgs']) ??
          parseJsonObjectMaybe(data['tool_args']) ??
          parseJsonObjectMaybe(data['arguments']) ??
          parseJsonObjectMaybe(data['args']) ??
          parseJsonObjectMaybe(data['input']) ??
          parseJsonObjectMaybe(fnObj?.['arguments']) ??
          parseJsonObjectMaybe(d['toolArgs']) ??
          parseJsonObjectMaybe(d['tool_args']) ??
          parseJsonObjectMaybe(d['arguments']) ??
          parseJsonObjectMaybe(d['input']) ??
          {};

        emitToolCall(lineNo, ts, rawCallId, tool, input, data);
        continue;
      }

      // 4) tool.execution_complete / tool_execution_complete
      if (
        typeNorm === 'tool.execution_complete' ||
        typeNorm === 'tool_execution_complete' ||
        typeNorm === 'tool.result' ||
        typeNorm === 'tool_result'
      ) {
        const callId =
          nonEmptyString(
            asString(data['toolCallId']) ??
              asString(data['tool_call_id']) ??
              asString(data['callId']) ??
              asString(data['call_id']) ??
              asString(data['id']) ??
              asString(d['toolCallId']) ??
              asString(d['tool_call_id']) ??
              asString(d['callId']),
          ) ?? '';

        ensureMetaBeforeFact(ts);
        const pending = callId.length > 0 ? this.pendingCalls.get(callId) : undefined;
        if (pending !== undefined) {
          this.pendingCalls.delete(callId);
        }

        const tool =
          nonEmptyString(
            asString(data['toolName']) ??
              asString(data['tool_name']) ??
              asString(data['name']) ??
              asString(data['tool']) ??
              asString(d['toolName']) ??
              asString(d['tool_name']) ??
              asString(d['name']),
          ) ??
          pending?.tool ??
          'unknown';

        const rawError = data['error'] ?? d['error'];
        const errorObj = asObject(rawError);
        const errorText =
          nonEmptyString(asString(rawError)) ??
          nonEmptyString(asString(errorObj?.['message'])) ??
          nonEmptyString(extractTextFromContent(rawError));
        const stderr = nonEmptyString(asString(data['stderr']) ?? asString(d['stderr']));
        const statusLower = asString(data['status'] ?? d['status'])?.trim().toLowerCase();
        const isError =
          data['success'] === false ||
          d['success'] === false ||
          data['isError'] === true ||
          data['is_error'] === true ||
          d['isError'] === true ||
          d['is_error'] === true ||
          data['ok'] === false ||
          d['ok'] === false ||
          statusLower === 'error' ||
          statusLower === 'failed' ||
          statusLower === 'failure' ||
          errorText !== undefined;

        const outputRaw =
          data['result'] ??
          data['output'] ??
          data['content'] ??
          data['stdout'] ??
          d['toolResult'] ??
          d['tool_result'] ??
          d['result'] ??
          d['output'];
        let resultText = extractTextFromContent(outputRaw).trim();
        if (resultText.length === 0) {
          const fallbackParts = [errorText, stderr].filter((v): v is string => v !== undefined);
          resultText = fallbackParts.join('\n');
        } else if (isError && errorText !== undefined && !resultText.includes(errorText)) {
          resultText = `${resultText}\n${errorText}`;
        } else if (isError && stderr !== undefined && !resultText.includes(stderr)) {
          resultText = `${resultText}\n${stderr}`;
        }

        const durationMs =
          asNumber(
            data['durationMs'] ??
              data['duration_ms'] ??
              data['elapsedMs'] ??
              data['elapsed_ms'] ??
              d['durationMs'],
          ) ?? (pending !== undefined ? Math.max(0, ts - pending.startedAt) : undefined);

        const errorSummary = isError
          ? summarize(resultText.length > 0 ? resultText : `Tool ${tool} failed`, ERROR_SUMMARY_LIMIT)
          : undefined;
        const errorFingerprint =
          isError && errorSummary !== undefined
            ? this.normalizeFingerprint(errorSummary)
            : undefined;
        const outputSummary = extractVerificationSummary(resultText, isError);

        const finished: ActionFinishedFact = {
          kind: 'action_finished',
          id: this.uniqueId(`${this.sessionId}:l${lineNo}:result`),
          parentId: this.previousFactId,
          ts,
          callId,
          tool,
          isError,
          ...(durationMs !== undefined ? { durationMs } : {}),
          ...(errorSummary !== undefined ? { errorSummary } : {}),
          ...(errorFingerprint !== undefined && errorFingerprint.length > 0
            ? { errorFingerprint }
            : {}),
          ...(outputSummary !== undefined ? { outputSummary } : {}),
        };
        pushFact(finished);
        continue;
      }

      // 5) assistant.message / assistant_message
      if (typeNorm === 'assistant.message' || typeNorm === 'assistant_message') {
        const messageObj = asObject(data['message']);
        const rawContent =
          data['content'] ?? messageObj?.['content'] ?? data['text'] ?? d['content'] ?? d['text'];
        const textCandidates = [
          asString(data['text']),
          extractTextFromContent(rawContent),
          asString(messageObj?.['text']),
        ].filter((v): v is string => v !== undefined && v.trim().length > 0);
        const joinedText = textCandidates[0]?.trim() ?? '';

        const contentThinking = extractThinkingFromContent(rawContent);
        const directThinking =
          asString(data['reasoningText']) ??
          asString(data['reasoning_text']) ??
          asString(data['thinking']) ??
          asString(data['reasoning']) ??
          asString(data['reasoning_content']) ??
          asString(data['reasoningContent']) ??
          asString(messageObj?.['thinking']) ??
          asString(messageObj?.['reasoning_content']) ??
          '';
        const hasThinking = contentThinking.hasThinking || directThinking.trim().length > 0;
        const thinkingLength = contentThinking.thinkingLength + directThinking.trim().length;

        interface QueuedEmbeddedCall {
          readonly rawId: string | undefined;
          readonly toolName: string;
          readonly toolInput: JsonObject;
          readonly callObj: JsonObject;
        }
        const queuedEmbeddedCalls: QueuedEmbeddedCall[] = [];
        const queuedCallIds = new Set<string>();
        const embeddedCalls =
          asArray(data['toolRequests']) ??
          asArray(data['tool_requests']) ??
          asArray(data['toolCalls']) ??
          asArray(data['tool_calls']) ??
          asArray(messageObj?.['tool_calls']) ??
          asArray(d['toolRequests']) ??
          asArray(d['tool_calls']);
        if (embeddedCalls !== undefined) {
          for (const rawCall of embeddedCalls) {
            const callObj = asObject(rawCall);
            if (callObj === undefined) continue;
            const fnObj = asObject(callObj['function']);
            const rawId = nonEmptyString(
              asString(callObj['toolCallId']) ??
                asString(callObj['tool_call_id']) ??
                asString(callObj['id']) ??
                asString(callObj['callId']),
            );
            if (rawId !== undefined) {
              if (this.seenToolCallIds.has(rawId) || queuedCallIds.has(rawId)) {
                continue;
              }
              queuedCallIds.add(rawId);
            }
            const toolName =
              nonEmptyString(
                asString(callObj['name']) ??
                  asString(callObj['toolName']) ??
                  asString(callObj['tool_name']) ??
                  asString(callObj['tool']) ??
                  asString(fnObj?.['name']),
              ) ?? 'unknown';
            const toolInput =
              parseJsonObjectMaybe(callObj['arguments']) ??
              parseJsonObjectMaybe(callObj['toolArgs']) ??
              parseJsonObjectMaybe(callObj['args']) ??
              parseJsonObjectMaybe(callObj['input']) ??
              parseJsonObjectMaybe(fnObj?.['arguments']) ??
              {};
            queuedEmbeddedCalls.push({ rawId, toolName, toolInput, callObj });
          }
        }
        const emittedToolCallsInMsg = queuedEmbeddedCalls.length;

        const usage =
          asObject(data['usage']) ??
          asObject(messageObj?.['usage']) ??
          asObject(d['usage']) ??
          data;
        const {
          outputTokens,
          totalTokens,
          uncachedInputTokens,
          cacheReadTokens,
          cacheWriteTokens,
        } = normalizeUsageTelemetry(usage);

        const model =
          nonEmptyString(
            asString(data['model']) ?? asString(messageObj?.['model']) ?? asString(d['model']),
          ) ?? this.defaultModel;
        const provider =
          nonEmptyString(asString(data['provider']) ?? asString(d['provider'])) ?? 'github-copilot';
        const stopReason = mapCopilotStopReason(
          asString(data['stopReason']) ??
            asString(data['stop_reason']) ??
            asString(data['finishReason']) ??
            asString(data['finish_reason']) ??
            asString(messageObj?.['stop_reason']) ??
            asString(d['stopReason']),
        );
        const rawErr =
          nonEmptyString(asString(data['error'])) ??
          nonEmptyString(asString(asObject(data['error'])?.['message'])) ??
          nonEmptyString(asString(d['error']));
        const errorMessage = rawErr !== undefined ? summarize(rawErr, ERROR_SUMMARY_LIMIT) : undefined;

        ensureMetaBeforeFact(ts);
        const note: AssistantNoteFact = {
          kind: 'assistant_note',
          id: this.uniqueId(`${this.sessionId}:l${lineNo}:note`),
          parentId: this.previousFactId,
          ts,
          text: joinedText.length > 0 ? summarize(joinedText, NOTE_TEXT_LIMIT) : '',
          hasThinking,
          ...(stopReason !== undefined ? { stopReason } : {}),
          ...(model !== undefined ? { model } : {}),
          provider,
          ...(errorMessage !== undefined ? { errorMessage } : {}),
          ...(thinkingLength > 0 ? { thinkingLength } : {}),
          ...(emittedToolCallsInMsg > 0 ? { toolCallCount: emittedToolCallsInMsg } : {}),
          ...(outputTokens !== undefined ? { outputTokens } : {}),
          ...(totalTokens !== undefined ? { totalTokens } : {}),
          ...(uncachedInputTokens !== undefined ? { uncachedInputTokens } : {}),
          ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
          ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
        };
        pushFact(note);
        for (const call of queuedEmbeddedCalls) {
          emitToolCall(lineNo, ts, call.rawId, call.toolName, call.toolInput, call.callObj);
        }
        continue;
      }

      // 6) session.error / session_error
      if (typeNorm === 'session.error' || typeNorm === 'session_error') {
        const rawErr =
          nonEmptyString(asString(data['message'])) ??
          nonEmptyString(asString(data['error'])) ??
          nonEmptyString(asString(asObject(data['error'])?.['message'])) ??
          nonEmptyString(asString(data['reason'])) ??
          nonEmptyString(asString(d['message'])) ??
          nonEmptyString(asString(d['error']));

        ensureMetaBeforeFact(ts);
        const note: AssistantNoteFact = {
          kind: 'assistant_note',
          id: this.uniqueId(`${this.sessionId}:l${lineNo}:error-note`),
          parentId: this.previousFactId,
          ts,
          text: rawErr !== undefined ? summarize(rawErr, NOTE_TEXT_LIMIT) : '',
          hasThinking: false,
          stopReason: 'error',
          ...(this.defaultModel !== undefined ? { model: this.defaultModel } : {}),
          provider: 'github-copilot',
          ...(rawErr !== undefined
            ? { errorMessage: summarize(rawErr, ERROR_SUMMARY_LIMIT) }
            : {}),
        };
        pushFact(note);

        const aborted: LifecycleFact = {
          kind: 'lifecycle',
          id: this.uniqueId(`${this.sessionId}:l${lineNo}:aborted`),
          parentId: this.previousFactId,
          ts,
          state: 'aborted',
          detail: 'error',
        };
        pushFact(aborted);
        continue;
      }

      // 7) session.task_complete / session.idle / session.end / assistant.turn_end
      if (
        typeNorm === 'session.task_complete' ||
        typeNorm === 'session_task_complete' ||
        typeNorm === 'session.idle' ||
        typeNorm === 'session_idle' ||
        typeNorm === 'session.end' ||
        typeNorm === 'session_end' ||
        typeNorm === 'assistant.turn_end' ||
        typeNorm === 'assistant_turn_end'
      ) {
        const reason = nonEmptyString(
          asString(data['reason']) ??
            asString(data['stopReason']) ??
            asString(data['stop_reason']) ??
            asString(data['status']) ??
            asString(d['reason']),
        );
        const reasonLower = reason?.toLowerCase();
        const errMsg = nonEmptyString(
          asString(data['error']) ??
            asString(asObject(data['error'])?.['message']) ??
            asString(d['error']),
        );

        ensureMetaBeforeFact(ts);
        if (
          reasonLower === 'interrupted' ||
          reasonLower === 'aborted' ||
          reasonLower === 'failed' ||
          reasonLower === 'error' ||
          reasonLower === 'cancelled'
        ) {
          const note: AssistantNoteFact = {
            kind: 'assistant_note',
            id: this.uniqueId(`${this.sessionId}:l${lineNo}:end-note`),
            parentId: this.previousFactId,
            ts,
            text: errMsg !== undefined ? summarize(errMsg, NOTE_TEXT_LIMIT) : '',
            hasThinking: false,
            stopReason: reasonLower,
            ...(this.defaultModel !== undefined ? { model: this.defaultModel } : {}),
            provider: 'github-copilot',
            ...(errMsg !== undefined
              ? { errorMessage: summarize(errMsg, ERROR_SUMMARY_LIMIT) }
              : {}),
          };
          pushFact(note);

          const aborted: LifecycleFact = {
            kind: 'lifecycle',
            id: this.uniqueId(`${this.sessionId}:l${lineNo}:aborted`),
            parentId: this.previousFactId,
            ts,
            state: 'aborted',
            detail: reasonLower,
          };
          pushFact(aborted);
        } else {
          const idle: LifecycleFact = {
            kind: 'lifecycle',
            id: this.uniqueId(`${this.sessionId}:l${lineNo}:idle`),
            parentId: this.previousFactId,
            ts,
            state: 'idle',
            ...(reasonLower !== undefined ? { detail: reasonLower } : {}),
          };
          pushFact(idle);
        }
        continue;
      }

      // 8) compaction events
      if (typeNorm === 'session.compaction_start' || typeNorm === 'session_compaction_start') {
        ensureMetaBeforeFact(ts);
        const compacting: LifecycleFact = {
          kind: 'lifecycle',
          id: this.uniqueId(`${this.sessionId}:l${lineNo}:compacting`),
          parentId: this.previousFactId,
          ts,
          state: 'compacting',
        };
        pushFact(compacting);
        continue;
      }

      if (
        typeNorm === 'session.compaction_complete' ||
        typeNorm === 'session_compaction_complete' ||
        typeNorm === 'session.compact' ||
        typeNorm === 'compaction'
      ) {
        ensureMetaBeforeFact(ts);
        const tokensBefore = asNumber(
          data['tokensBefore'] ??
            data['preTokens'] ??
            data['preCompactionTokens'] ??
            data['tokens_before'],
        );
        const summaryText = nonEmptyString(
          asString(data['summary']) ??
            asString(data['summarySnippet']) ??
            asString(data['summaryContent']) ??
            asString(data['content']),
        );
        const compaction: CompactionFact = {
          kind: 'compaction',
          id: this.uniqueId(`${this.sessionId}:l${lineNo}:compact`),
          parentId: this.previousFactId,
          ts,
          ...(tokensBefore !== undefined ? { tokensBefore } : {}),
          ...(summaryText !== undefined
            ? { summarySnippet: summarize(summaryText, ERROR_SUMMARY_LIMIT) }
            : {}),
        };
        pushFact(compaction);
      }
    }

    return { events, warnings };
  }

  private pickCwd(obj: JsonObject): string | undefined {
    const contextObj = asObject(obj['context']) ?? asObject(obj['workspace']);
    for (const source of contextObj !== undefined ? [contextObj, obj] : [obj]) {
      const val = nonEmptyString(
        asString(source['cwd']) ??
          asString(source['workspace']) ??
          asString(source['projectDir']) ??
          asString(source['project_dir']) ??
          asString(source['workingDirectory']) ??
          asString(source['working_directory']),
      );
      if (val !== undefined) return val;
    }
    return undefined;
  }

  private extractPromptText(data: JsonObject, root: JsonObject): string {
    for (const source of [data, root]) {
      for (const key of ['content', 'transformedContent', 'prompt', 'text', 'userMessage', 'user_message']) {
        const extracted = extractTextFromContent(source[key]).trim();
        if (extracted.length > 0) return extracted;
      }
      const msg = source['message'];
      if (typeof msg === 'string' && msg.trim().length > 0) {
        return msg.trim();
      }
      const msgObj = asObject(msg);
      if (msgObj !== undefined) {
        const extracted = extractTextFromContent(msgObj['content'] ?? msgObj['text']).trim();
        if (extracted.length > 0) return extracted;
      }
    }
    return '';
  }

  private uniqueId(base: string): string {
    if (!this.seenFactIds.has(base)) {
      this.recordSeenFactId(base);
      return base;
    }
    let suffix = 2;
    for (;;) {
      const candidate = `${base}~${suffix}`;
      if (!this.seenFactIds.has(candidate)) {
        this.recordSeenFactId(candidate);
        return candidate;
      }
      suffix += 1;
    }
  }

  private recordSeenFactId(id: string): void {
    if (this.seenFactIds.size >= CopilotSessionParser.MAX_SEEN_FACT_IDS) {
      const oldest = this.seenFactIds.values().next().value;
      if (oldest !== undefined) {
        this.seenFactIds.delete(oldest);
      }
    }
    this.seenFactIds.add(id);
  }
}

export function parseCopilotSession(
  contentOrBuffer: string | Buffer,
  sourcePath: string,
  options?: CopilotParserOptions,
): IngestedSessionData {
  const content = Buffer.isBuffer(contentOrBuffer)
    ? contentOrBuffer.toString('utf8')
    : contentOrBuffer;

  const parser = new CopilotSessionParser({
    ...options,
    sourcePath,
  });
  const { events, warnings } = parser.feed(content);

  let finalEvents = events;
  if (!parser.isMetaEmitted) {
    const meta = parser.buildSessionMeta(parser.lastTimestamp);
    const first = events[0];
    if (first !== undefined && first.parentId === null) {
      finalEvents = [meta, { ...first, parentId: meta.id } as FactEvent, ...events.slice(1)];
    } else {
      finalEvents = [meta, ...events];
    }
  }

  return {
    sessionId: parser.knownSessionId,
    cwd: parser.knownCwd,
    agentType: COPILOT_AGENT_TYPE,
    events: finalEvents,
    warnings,
  };
}
