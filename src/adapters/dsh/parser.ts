// ============================================================================
// DeepSeek Harness (`dsh`) Session JSONL / .jsonl.zstd → canonical FactEvent[]
//
// 支持 Event-Sourced Session Log 格式：
// - 纯文本 `.jsonl` 与 Zstandard 压缩 `.jsonl.zstd`（使用 Node 22 内置 zlib.zstdDecompressSync，
//   在旧版 Node 无该函数时优雅降级，绝不崩溃）；
// - 首行 `SessionHeader` + 后续 `SessionEvent`（`user/message`、`turn/start`、`tool/call`、
//   `tool/result`、`assistant/message`、`assistant/text`、`step/end`、`turn/end`、`hook/*` 等）；
// - 维护 `DshSessionParser` 增量状态机（`lineCounter` + `seenSeqs` + `seenToolCallIds`），
//   既可一次性全量解析，也支持 `.jsonl` 字节偏移增量尾随与 `.jsonl.zstd` 全量重解压增量去重。
// ============================================================================

import path from 'node:path';
import * as zlib from 'node:zlib';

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

export const DSH_AGENT_TYPE = 'dsh';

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
  'exec',
  'exec_command',
  'run_command',
  'run_shell_command',
  'shell_command',
  'execute_command',
  'execute_bash',
  'terminal',
  'monitor',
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
]);

const SILENT_EVENT_TYPES: ReadonlySet<string> = new Set([
  'hook/invoked',
  'hook/result',
  'hook_invoked',
  'hook_result',
]);

export interface DshParserOptions {
  classifyAction?: (tool: string, args?: Record<string, unknown>) => ActionCategory;
  normalizeErrorFingerprint?: (text: string) => string;
  parentSessionId?: string;
}

export interface DshSessionParserConfig extends DshParserOptions {
  readonly sourcePath?: string;
}

export interface DshFeedResult {
  readonly events: readonly FactEvent[];
  readonly warnings: readonly string[];
}

export interface DecodedDshBuffer {
  readonly text: string;
  readonly warnings: readonly string[];
  readonly supported: boolean;
}

type JsonObject = Record<string, unknown>;

interface PendingCall {
  readonly tool: string;
  readonly startedAt: number;
}

function asObject(value: unknown): JsonObject | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  return value as JsonObject;
}

function asArray(value: unknown): readonly unknown[] | undefined {
  return Array.isArray(value) ? (value as readonly unknown[]) : undefined;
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
  return trimmed.length === 0 ? undefined : trimmed;
}

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/gu, ' ').trim();
}

function summarize(text: string, limit: number): string {
  const collapsed = collapseWhitespace(text);
  return collapsed.length > limit ? `${collapsed.slice(0, limit)}…` : collapsed;
}

function firstLineOf(text: string): string {
  const head = text.replace(/\r\n?/gu, '\n').split('\n')[0] ?? '';
  return collapseWhitespace(head);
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
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed.startsWith('{')) return undefined;
  try {
    return asObject(JSON.parse(trimmed));
  } catch {
    return undefined;
  }
}

function extractTextFromContent(content: unknown): string {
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
      if (
        bType === undefined ||
        bType === 'text' ||
        bType === 'input_text' ||
        bType === 'output_text'
      ) {
        const text = asString(obj['text']) ?? asString(obj['content']);
        if (text !== undefined && text.length > 0) parts.push(text);
      }
    }
    return parts.join('\n');
  }
  const obj = asObject(content);
  if (obj !== undefined) {
    const text =
      asString(obj['text']) ??
      asString(obj['content']) ??
      asString(obj['message']) ??
      asString(obj['stdout']);
    if (text !== undefined) return text;
  }
  return '';
}

function extractThinkingFromContent(content: unknown): {
  hasThinking: boolean;
  thinkingLength: number;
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
    for (const key of ['command', 'cmd', 'commandLine', 'command_line', 'shellCommand', 'script']) {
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

function analyzeDshEditStats(
  toolLower: string,
  input: JsonObject,
):
  | {
      readonly addedLines: number;
      readonly removedLines: number;
      readonly changedSymbols: readonly string[];
    }
  | undefined {
  if (toolLower === 'edit' || toolLower === 'edit_file' || toolLower === 'str_replace') {
    const oldText =
      asString(input['old_string']) ?? asString(input['oldText']) ?? asString(input['old_str']);
    const newText =
      asString(input['new_string']) ?? asString(input['newText']) ?? asString(input['new_str']);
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
        asString(hunk['old_string']) ?? asString(hunk['oldText']) ?? asString(hunk['target']);
      const newText =
        asString(hunk['new_string']) ?? asString(hunk['newText']) ?? asString(hunk['replacement']);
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
  if (toolLower === 'write' || toolLower === 'write_file' || toolLower === 'create_file') {
    const content = asString(input['content']) ?? asString(input['file_text']);
    if (content === undefined) return undefined;
    return analyzeCodeEdit(undefined, content);
  }
  return undefined;
}

function mapTodoStatus(raw: string | undefined): PlanStepStatus {
  const normalized = raw?.trim().toLowerCase();
  if (normalized === 'completed' || normalized === 'done') return 'done';
  if (normalized === 'in_progress' || normalized === 'running') return 'in_progress';
  if (normalized === 'skipped') return 'skipped';
  if (normalized === 'failed' || normalized === 'error') return 'failed';
  return 'pending';
}

function extractPlanSteps(input: JsonObject): PlanStepItem[] {
  const rawSteps = asArray(input['todos']) ?? asArray(input['steps']) ?? asArray(input['plan']);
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

function mapDshStopReason(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  if (trimmed === 'end_turn' || trimmed === 'stop_sequence' || trimmed === 'completed') {
    return 'stop';
  }
  if (trimmed === 'max_tokens') return 'length';
  return trimmed;
}

// ============================================================================
// Zstandard (.jsonl.zstd) 解压与路径启发式
// ============================================================================

export function isDshZstdPath(sourcePath: string): boolean {
  return sourcePath.trim().toLowerCase().endsWith('.jsonl.zstd');
}

export function stripDshSessionExtension(fileName: string): string {
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.jsonl.zstd')) {
    return fileName.slice(0, -'.jsonl.zstd'.length);
  }
  if (lower.endsWith('.jsonl')) {
    return fileName.slice(0, -'.jsonl'.length);
  }
  return fileName;
}

export function decompressZstdBufferSync(buffer: Buffer): {
  readonly data?: Buffer;
  readonly supported: boolean;
  readonly error?: string;
} {
  const zstdDecompressSync = (
    zlib as unknown as { zstdDecompressSync?: (input: Uint8Array) => Buffer }
  ).zstdDecompressSync;

  if (typeof zstdDecompressSync !== 'function') {
    return {
      supported: false,
      error: '当前 Node 运行时不支持 zlib.zstdDecompressSync，已跳过 .jsonl.zstd 解压',
    };
  }

  try {
    return {
      supported: true,
      data: zstdDecompressSync(buffer),
    };
  } catch (error) {
    return {
      supported: true,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export function decodeDshSessionBuffer(buffer: Buffer, sourcePath: string): DecodedDshBuffer {
  if (!isDshZstdPath(sourcePath)) {
    return {
      text: buffer.toString('utf8'),
      warnings: [],
      supported: true,
    };
  }

  const decompressed = decompressZstdBufferSync(buffer);
  if (!decompressed.supported) {
    return {
      text: '',
      warnings: [`${decompressed.error ?? '不支持 zstd 解压'}（${sourcePath}）`],
      supported: false,
    };
  }
  if (decompressed.data === undefined) {
    return {
      text: '',
      warnings: [`解压 .jsonl.zstd 失败（${sourcePath}）：${decompressed.error ?? '未知错误'}`],
      supported: true,
    };
  }
  return {
    text: decompressed.data.toString('utf8'),
    warnings: [],
    supported: true,
  };
}

export function inspectDshSourcePath(sourcePath: string | undefined): {
  readonly sessionId: string;
} {
  if (sourcePath === undefined || sourcePath.length === 0 || sourcePath === '<memory>') {
    return { sessionId: 'unknown-dsh-session' };
  }
  const normalized = sourcePath.replace(/\\/gu, '/');
  const baseName = path.posix.basename(normalized);
  const stem = stripDshSessionExtension(baseName);
  if (stem.length > 0 && stem.toLowerCase() !== 'session') {
    return { sessionId: stem };
  }
  const parentDir = path.posix.basename(path.posix.dirname(normalized));
  if (parentDir.length > 0 && parentDir !== '.' && parentDir !== '/' && parentDir !== 'sessions') {
    return { sessionId: parentDir };
  }
  return { sessionId: stem.length > 0 ? stem : 'unknown-dsh-session' };
}

interface NormalizedUsageTelemetry {
  readonly outputTokens?: number;
  readonly totalTokens?: number;
  readonly uncachedInputTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly hasUsage: boolean;
}

/**
 * 归一化多协议（DeepSeek/OpenAI `prompt_tokens` 含缓存 vs Anthropic `input_tokens` 仅未命中）的用量口径，
 * 避免在缺失 `total_tokens` 时把 `cached_tokens` / `prompt_cache_hit_tokens` 重复计入 `totalTokens` 并补齐缓存拆分字段。
 */
function normalizeUsageTelemetry(usage: JsonObject | undefined): NormalizedUsageTelemetry {
  if (usage === undefined) return { hasUsage: false };

  const promptTokensRaw = asNumber(usage['prompt_tokens'] ?? usage['promptTokens']);
  const inputTokensRaw = asNumber(usage['input_tokens'] ?? usage['inputTokens']);
  const outputTokens = asNumber(
    usage['output_tokens'] ??
      usage['completion_tokens'] ??
      usage['outputTokens'] ??
      usage['completionTokens'],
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
  const explicitTotal = asNumber(usage['total_tokens'] ?? usage['totalTokens']);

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
        hasUsage,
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
      hasUsage,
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
      hasUsage,
      ...(outputTokens !== undefined ? { outputTokens } : {}),
      ...(totalTokens !== undefined ? { totalTokens } : {}),
    };
  }
  return {
    hasUsage,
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

export class DshSessionParser {
  private readonly classifyAction: (tool: string, args?: Record<string, unknown>) => ActionCategory;
  private readonly normalizeFingerprint: (text: string) => string;
  private readonly sourcePath: string;

  private sessionId: string;
  private cwd = '';
  private defaultModel: string | undefined;
  private parentSession: string | undefined;
  private subagentType: string | undefined;
  private headerSeen = false;
  private metaEmitted = false;

  private previousFactId: string | null = null;
  private lastTs = 0;
  private lineCounter = 0;
  private callSeq = 0;
  private static readonly MAX_SEEN_FACT_IDS = 4096;
  private readonly seenFactIds = new Set<string>();
  private readonly seenSeqs = new Set<number>();
  private readonly seenToolCallIds = new Set<string>();
  private readonly pendingCalls = new Map<string, PendingCall>();

  constructor(config?: DshSessionParserConfig) {
    this.classifyAction = config?.classifyAction ?? domainClassifyAction;
    this.normalizeFingerprint = config?.normalizeErrorFingerprint ?? domainNormalizeErrorFingerprint;
    this.sourcePath = config?.sourcePath ?? '<memory>';

    const pathInfo = inspectDshSourcePath(this.sourcePath);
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
      agentType: DSH_AGENT_TYPE,
      ...(this.parentSession !== undefined ? { parentSession: this.parentSession } : {}),
      ...(this.subagentType !== undefined ? { subagentType: this.subagentType } : {}),
    };
  }

  /**
   * 为 `.jsonl.zstd` 快照重放提供无重复增量喂入：
   * 仅解析超出当前已处理行数 `lineCounter` 的新增行，同时配合 `seenSeqs` 防重。
   */
  feedSnapshot(fullText: string): DshFeedResult {
    const rawLines = fullText.split(/\r?\n/u);
    if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') {
      rawLines.pop();
    }
    if (rawLines.length <= this.lineCounter) {
      return { events: [], warnings: [] };
    }
    const delta = rawLines.slice(this.lineCounter).join('\n');
    return this.feed(delta);
  }

  feed(content: string): DshFeedResult {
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
      const callId = rawCallId ?? `dsh_call_${++this.callSeq}`;
      const toolLower = tool.trim().toLowerCase();

      ensureMetaBeforeFact(ts);
      this.pendingCalls.set(callId, { tool, startedAt: ts });

      const category = this.classifyAction(tool, input);
      const targetPath = pickTargetPath(input, extra);
      const readRange = pickReadRange(input);
      const editStats = analyzeDshEditStats(toolLower, input);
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
            asString(input['agentPreset']) ??
              asString(input['subagent_type']) ??
              asString(input['subagentType']) ??
              asString(input['name']) ??
              asString(input['agent']),
          ) ?? 'dsh-subagent'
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

      // 1) SessionHeader（首行可无 type，或显式 session/header）
      if (this.isSessionHeaderObject(d, rawType)) {
        this.applySessionHeader(d);
        if (!this.metaEmitted) {
          pushFact(this.buildSessionMeta(this.lastTs));
        }
        continue;
      }

      const seq = asNumber(d['seq']);
      if (seq !== undefined) {
        if (this.seenSeqs.has(seq)) {
          continue;
        }
        this.seenSeqs.add(seq);
      }

      const data = asObject(d['data']) ?? asObject(d['payload']) ?? d;

      if (this.cwd.length === 0) {
        const eventCwd = this.pickCwd(data) ?? this.pickCwd(d);
        if (eventCwd !== undefined) {
          this.cwd = eventCwd;
        }
      }

      const headerModel = nonEmptyString(asString(data['model']) ?? asString(d['model']));
      if (this.defaultModel === undefined && headerModel !== undefined) {
        this.defaultModel = headerModel;
      }

      if (d['ignorable'] === true) {
        continue;
      }

      const typeLower = rawType?.toLowerCase();
      if (typeLower === undefined) {
        continue;
      }

      if (SILENT_EVENT_TYPES.has(typeLower)) {
        continue;
      }

      const ts = toEpochMs(
        d['time'] ?? d['ts'] ?? d['timestamp'] ?? d['createdAt'] ?? data['time'] ?? data['ts'],
        this.lastTs,
      );
      this.lastTs = Math.max(this.lastTs, ts);

      // 2) user/message | user_message | turn/start
      if (
        typeLower === 'user/message' ||
        typeLower === 'user_message' ||
        typeLower === 'turn/start' ||
        typeLower === 'turn_start'
      ) {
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
        } else if (typeLower === 'turn/start' || typeLower === 'turn_start') {
          ensureMetaBeforeFact(ts);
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

      // 3) tool/call
      if (typeLower === 'tool/call' || typeLower === 'tool_call') {
        const rawCallId = nonEmptyString(
          asString(data['callId']) ??
            asString(data['call_id']) ??
            asString(data['toolCallId']) ??
            asString(data['tool_call_id']) ??
            asString(data['id']) ??
            asString(d['callId']) ??
            asString(d['toolCallId']),
        );
        const fnObj = asObject(data['function']);
        const tool =
          nonEmptyString(
            asString(data['name']) ??
              asString(data['tool']) ??
              asString(data['toolName']) ??
              asString(data['tool_name']) ??
              asString(fnObj?.['name']) ??
              asString(d['name']) ??
              asString(d['tool']),
          ) ?? 'unknown';
        const input =
          parseJsonObjectMaybe(data['input']) ??
          parseJsonObjectMaybe(data['args']) ??
          parseJsonObjectMaybe(data['arguments']) ??
          parseJsonObjectMaybe(fnObj?.['arguments']) ??
          parseJsonObjectMaybe(d['input']) ??
          parseJsonObjectMaybe(d['args']) ??
          {};

        emitToolCall(lineNo, ts, rawCallId, tool, input, data);
        continue;
      }

      // 4) tool/result
      if (typeLower === 'tool/result' || typeLower === 'tool_result') {
        const callId =
          nonEmptyString(
            asString(data['callId']) ??
              asString(data['call_id']) ??
              asString(data['toolCallId']) ??
              asString(data['tool_call_id']) ??
              asString(data['id']) ??
              asString(d['callId']) ??
              asString(d['toolCallId']),
          ) ?? '';

        ensureMetaBeforeFact(ts);
        const pending = callId.length > 0 ? this.pendingCalls.get(callId) : undefined;
        if (pending !== undefined) {
          this.pendingCalls.delete(callId);
        }

        const tool =
          nonEmptyString(
            asString(data['name']) ??
              asString(data['tool']) ??
              asString(data['toolName']) ??
              asString(data['tool_name']) ??
              asString(d['name']) ??
              asString(d['tool']),
          ) ??
          pending?.tool ??
          'unknown';

        const rawError = data['error'] ?? d['error'];
        const errorText =
          nonEmptyString(extractTextFromContent(rawError)) ??
          nonEmptyString(asString(asObject(rawError)?.['message']));
        const stderr = nonEmptyString(asString(data['stderr']) ?? asString(d['stderr']));
        const statusLower = asString(data['status'])?.trim().toLowerCase();
        const isError =
          data['isError'] === true ||
          data['is_error'] === true ||
          d['isError'] === true ||
          d['is_error'] === true ||
          data['ok'] === false ||
          data['success'] === false ||
          statusLower === 'error' ||
          statusLower === 'failed' ||
          errorText !== undefined;

        const outputRaw =
          data['output'] ?? data['result'] ?? data['content'] ?? data['stdout'] ?? d['output'];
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
          asNumber(data['durationMs'] ?? data['duration_ms'] ?? data['elapsedMs'] ?? d['durationMs']) ??
          (pending !== undefined ? Math.max(0, ts - pending.startedAt) : undefined);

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

      // 5) assistant/message | assistant/text | step/end
      if (
        typeLower === 'assistant/message' ||
        typeLower === 'assistant_message' ||
        typeLower === 'assistant/text' ||
        typeLower === 'assistant_text' ||
        typeLower === 'step/end' ||
        typeLower === 'step_end'
      ) {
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
        const queueEmbeddedCall = (
          rawId: string | undefined,
          toolName: string,
          toolInput: JsonObject,
          callObj: JsonObject,
        ): void => {
          if (rawId !== undefined) {
            if (this.seenToolCallIds.has(rawId) || queuedCallIds.has(rawId)) {
              return;
            }
            queuedCallIds.add(rawId);
          }
          queuedEmbeddedCalls.push({ rawId, toolName, toolInput, callObj });
        };

        const embeddedCalls =
          asArray(data['tool_calls']) ??
          asArray(data['toolCalls']) ??
          asArray(messageObj?.['tool_calls']) ??
          asArray(d['tool_calls']);
        if (embeddedCalls !== undefined) {
          for (const rawCall of embeddedCalls) {
            const callObj = asObject(rawCall);
            if (callObj === undefined) continue;
            const fnObj = asObject(callObj['function']);
            const rawId = nonEmptyString(
              asString(callObj['id']) ??
                asString(callObj['callId']) ??
                asString(callObj['toolCallId']),
            );
            const toolName =
              nonEmptyString(
                asString(callObj['name']) ??
                  asString(callObj['tool']) ??
                  asString(fnObj?.['name']),
              ) ?? 'unknown';
            const toolInput =
              parseJsonObjectMaybe(callObj['input']) ??
              parseJsonObjectMaybe(callObj['args']) ??
              parseJsonObjectMaybe(callObj['arguments']) ??
              parseJsonObjectMaybe(fnObj?.['arguments']) ??
              {};
            queueEmbeddedCall(rawId, toolName, toolInput, callObj);
          }
        }

        const contentBlocks = asArray(rawContent);
        if (contentBlocks !== undefined) {
          for (const rawBlock of contentBlocks) {
            const block = asObject(rawBlock);
            if (block === undefined) continue;
            const bType = asString(block['type']);
            if (bType === 'tool_use' || bType === 'tool_call') {
              const rawId = nonEmptyString(
                asString(block['id']) ?? asString(block['callId']) ?? asString(block['toolCallId']),
              );
              const toolName =
                nonEmptyString(asString(block['name']) ?? asString(block['tool'])) ?? 'unknown';
              const toolInput =
                parseJsonObjectMaybe(block['input']) ?? parseJsonObjectMaybe(block['args']) ?? {};
              queueEmbeddedCall(rawId, toolName, toolInput, block);
            }
          }
        }
        const emittedToolCallsInMsg = queuedEmbeddedCalls.length;

        const usage = asObject(data['usage']) ?? asObject(messageObj?.['usage']) ?? asObject(d['usage']);
        const {
          hasUsage,
          outputTokens,
          totalTokens,
          uncachedInputTokens,
          cacheReadTokens,
          cacheWriteTokens,
        } = normalizeUsageTelemetry(usage);

        const model =
          nonEmptyString(asString(data['model']) ?? asString(messageObj?.['model']) ?? asString(d['model'])) ??
          this.defaultModel;
        const provider =
          nonEmptyString(asString(data['provider']) ?? asString(d['provider'])) ?? 'deepseek';
        const stopReason = mapDshStopReason(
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

        const hasMeaningfulNote =
          joinedText.length > 0 ||
          hasThinking ||
          hasUsage ||
          stopReason !== undefined ||
          errorMessage !== undefined ||
          emittedToolCallsInMsg > 0 ||
          typeLower === 'assistant/message' ||
          typeLower === 'assistant_message';

        if (hasMeaningfulNote) {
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
        }
        for (const call of queuedEmbeddedCalls) {
          emitToolCall(lineNo, ts, call.rawId, call.toolName, call.toolInput, call.callObj);
        }
        continue;
      }

      // 6) turn/end
      if (typeLower === 'turn/end' || typeLower === 'turn_end') {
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
            id: this.uniqueId(`${this.sessionId}:l${lineNo}:turn-end-note`),
            parentId: this.previousFactId,
            ts,
            text: errMsg !== undefined ? summarize(errMsg, NOTE_TEXT_LIMIT) : '',
            hasThinking: false,
            stopReason: reasonLower,
            ...(this.defaultModel !== undefined ? { model: this.defaultModel } : {}),
            provider: 'deepseek',
            ...(errMsg !== undefined ? { errorMessage: summarize(errMsg, ERROR_SUMMARY_LIMIT) } : {}),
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

      // 7) compaction
      if (
        typeLower === 'compaction' ||
        typeLower === 'session/compact' ||
        typeLower === 'compact'
      ) {
        ensureMetaBeforeFact(ts);
        const tokensBefore = asNumber(
          data['tokensBefore'] ?? data['preTokens'] ?? data['tokens_before'],
        );
        const summaryText = nonEmptyString(
          asString(data['summary']) ?? asString(data['summarySnippet']) ?? asString(data['content']),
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

  private isSessionHeaderObject(d: JsonObject, rawType: string | undefined): boolean {
    const typeLower = rawType?.toLowerCase();
    if (
      typeLower === 'session_header' ||
      typeLower === 'session/header' ||
      typeLower === 'header' ||
      typeLower === 'session'
    ) {
      return true;
    }
    if (this.headerSeen || rawType !== undefined) {
      return false;
    }
    return (
      typeof d['id'] === 'string' ||
      typeof d['sessionId'] === 'string' ||
      typeof d['session_id'] === 'string' ||
      d['createdAt'] !== undefined ||
      d['created_at'] !== undefined ||
      typeof d['workspace'] === 'string' ||
      typeof d['projectDir'] === 'string' ||
      typeof d['agentPreset'] === 'string'
    );
  }

  private applySessionHeader(d: JsonObject): void {
    this.headerSeen = true;
    const header = asObject(d['data']) ?? asObject(d['header']) ?? d;

    const headerSessionId = nonEmptyString(
      asString(header['id']) ?? asString(header['sessionId']) ?? asString(header['session_id']),
    );
    if (headerSessionId !== undefined && !this.metaEmitted) {
      this.sessionId = headerSessionId;
    }

    const headerCwd = this.pickCwd(header) ?? this.pickCwd(d);
    if (headerCwd !== undefined && this.cwd.length === 0) {
      this.cwd = headerCwd;
    }

    const model = nonEmptyString(asString(header['model']) ?? asString(d['model']));
    if (model !== undefined) {
      this.defaultModel = model;
    }

    const parentId = nonEmptyString(
      asString(header['parentSessionId']) ??
        asString(header['parent_session_id']) ??
        asString(header['parentSession']),
    );
    if (parentId !== undefined && this.parentSession === undefined) {
      this.parentSession = parentId;
    }

    const agentPreset = nonEmptyString(
      asString(header['agentPreset']) ??
        asString(header['agent_preset']) ??
        asString(header['subagentType']),
    );
    const delegationDepth = asNumber(header['delegationDepth'] ?? header['delegation_depth']);
    if (
      agentPreset !== undefined &&
      this.subagentType === undefined &&
      (this.parentSession !== undefined || (delegationDepth !== undefined && delegationDepth > 0))
    ) {
      this.subagentType = agentPreset;
    }

    const createdAt = toEpochMs(
      header['createdAt'] ??
        header['created_at'] ??
        header['time'] ??
        header['timestamp'] ??
        d['createdAt'],
      this.lastTs,
    );
    this.lastTs = Math.max(this.lastTs, createdAt);
  }

  private pickCwd(obj: JsonObject): string | undefined {
    return nonEmptyString(
      asString(obj['cwd']) ??
        asString(obj['workspace']) ??
        asString(obj['projectDir']) ??
        asString(obj['project_dir']) ??
        asString(obj['workingDirectory']),
    );
  }

  private extractPromptText(data: JsonObject, root: JsonObject): string {
    for (const source of [data, root]) {
      for (const key of ['prompt', 'text', 'content', 'userMessage', 'user_message']) {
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
    if (this.seenFactIds.size >= DshSessionParser.MAX_SEEN_FACT_IDS) {
      const oldest = this.seenFactIds.values().next().value;
      if (oldest !== undefined) {
        this.seenFactIds.delete(oldest);
      }
    }
    this.seenFactIds.add(id);
  }
}

export function parseDshSession(
  contentOrBuffer: string | Buffer,
  sourcePath: string,
  options?: DshParserOptions,
): IngestedSessionData {
  let content: string;
  const decodeWarnings: string[] = [];
  if (Buffer.isBuffer(contentOrBuffer)) {
    const decoded = decodeDshSessionBuffer(contentOrBuffer, sourcePath);
    content = decoded.text;
    decodeWarnings.push(...decoded.warnings);
  } else {
    content = contentOrBuffer;
  }

  const parser = new DshSessionParser({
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
    agentType: DSH_AGENT_TYPE,
    events: finalEvents,
    warnings: [...decodeWarnings, ...warnings],
  };
}
