// ============================================================================
// Claude Code Session JSONL → canonical FactEvent[] 解析内核
//
// 支持主会话（~/.claude/projects/<encoded-cwd>/<uuid>.jsonl）与
// 子会话（~/.claude/projects/<encoded-cwd>/<parentUuid>/subagents/agent-<id>.jsonl）。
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

export const CLAUDE_CODE_AGENT_TYPE = 'claude-code';

const ERROR_SUMMARY_LIMIT = 240;
const NOTE_TEXT_LIMIT = 600;
const SUBAGENT_TASK_LIMIT = 120;
const PLAN_STEP_TITLE_LIMIT = 120;
const MAX_PLAN_STEPS = 20;
const MAX_CHANGED_SYMBOLS = 6;

const NOISE_TYPES: ReadonlySet<string> = new Set([
  'api-request-blob',
  'api-request-shape',
  'api-request',
  'queue-operation',
  'atis-latch',
  'cost-state',
  'last-prompt',
  'progress',
  'file-history-snapshot',
  'file-history-delta',
  'ai-title',
  'mode',
  'permission-mode',
  'tools-used',
  'agent-name',
  'fork-context-ref',
]);

const SUBAGENT_PATH_PATTERN = /\/([^/]+)\/subagents\/(agent-[^/.]+)\.jsonl$/u;

const SYNTHETIC_USER_XML_PATTERNS: readonly RegExp[] = [
  /<local-command-[a-z0-9_-]*>[\s\S]*?<\/local-command-[a-z0-9_-]*>/giu,
  /<command-message>[\s\S]*?<\/command-message>/giu,
  /<system-reminder>[\s\S]*?<\/system-reminder>/giu,
  /<task-notification>[\s\S]*?<\/task-notification>/giu,
];

const COMMAND_NAME_PATTERN = /<command-name>([\s\S]*?)<\/command-name>/giu;
const COMMAND_ARGS_PATTERN = /<command-args>([\s\S]*?)<\/command-args>/giu;
const LOCAL_SILENT_COMMANDS: ReadonlySet<string> = new Set(['/clear', '/exit', '/quit']);

const SYNTHETIC_USER_PREFIX_PATTERN =
  /^<(?:local-command-[a-z0-9_-]*|command-name|command-message|command-args|system-reminder|task-notification)\b/iu;

export interface ClaudeCodeParserOptions {
  classifyAction?: (tool: string, args?: Record<string, unknown>) => ActionCategory;
  normalizeErrorFingerprint?: (text: string) => string;
  parentSessionId?: string;
}

export interface ClaudeCodeSessionParserConfig extends ClaudeCodeParserOptions {
  readonly sourcePath?: string;
}

export interface ClaudeFeedResult {
  readonly events: readonly FactEvent[];
  readonly warnings: readonly string[];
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

function extractTextFromBlocks(content: unknown): string {
  if (typeof content === 'string') return content;
  const arr = asArray(content);
  if (arr === undefined) return '';
  const parts: string[] = [];
  for (const item of arr) {
    if (typeof item === 'string') {
      parts.push(item);
      continue;
    }
    const obj = asObject(item);
    if (obj === undefined) continue;
    const type = asString(obj['type']);
    if (type === 'text' || type === 'input_text' || type === 'output_text') {
      const text = asString(obj['text']);
      if (text !== undefined && text.length > 0) parts.push(text);
    }
  }
  return parts.join('\n');
}

function countImageBlocks(content: unknown): number {
  const arr = asArray(content);
  if (arr === undefined) return 0;
  let count = 0;
  for (const item of arr) {
    const obj = asObject(item);
    if (obj !== undefined && asString(obj['type']) === 'image') {
      count += 1;
    }
  }
  return count;
}

function cleanClaudeUserPrompt(raw: string): string {
  let cleaned = raw;
  for (const pattern of SYNTHETIC_USER_XML_PATTERNS) {
    cleaned = cleaned.replace(pattern, '');
  }

  let commandName = '';
  cleaned = cleaned.replace(COMMAND_NAME_PATTERN, (_full, inner: string) => {
    const trimmed = inner.trim();
    if (trimmed.length > 0 && commandName.length === 0) {
      commandName = trimmed;
    }
    return '';
  });

  let commandArgs = '';
  cleaned = cleaned.replace(COMMAND_ARGS_PATTERN, (_full, inner: string) => {
    const trimmed = inner.trim();
    if (trimmed.length > 0 && commandArgs.length === 0) {
      commandArgs = trimmed;
    }
    return '';
  });

  if (commandName.length > 0 && !LOCAL_SILENT_COMMANDS.has(commandName.toLowerCase())) {
    const commandLine = commandArgs.length > 0 ? `${commandName} ${commandArgs}` : commandName;
    const rest = cleaned.trim();
    cleaned = rest.length > 0 ? `${commandLine}\n${rest}` : commandLine;
  }

  cleaned = cleaned.trim();
  if (cleaned.length === 0 || SYNTHETIC_USER_PREFIX_PATTERN.test(cleaned)) {
    return '';
  }
  return cleaned;
}

function mapTodoStatus(raw: string | undefined): PlanStepStatus {
  const normalized = raw?.trim().toLowerCase();
  if (normalized === 'completed' || normalized === 'done') return 'done';
  if (normalized === 'in_progress' || normalized === 'running') return 'in_progress';
  if (normalized === 'skipped') return 'skipped';
  if (normalized === 'failed' || normalized === 'error') return 'failed';
  return 'pending';
}

function parseTodoWriteSteps(input: JsonObject): PlanStepItem[] {
  const todos = asArray(input['todos']);
  if (todos === undefined) return [];
  const steps: PlanStepItem[] = [];
  for (const item of todos) {
    if (steps.length >= MAX_PLAN_STEPS) break;
    const obj = asObject(item);
    if (obj === undefined) continue;
    const title =
      nonEmptyString(asString(obj['content'])) ??
      nonEmptyString(asString(obj['title'])) ??
      nonEmptyString(asString(obj['task']));
    if (title === undefined) continue;
    steps.push({
      title: summarize(title, PLAN_STEP_TITLE_LIMIT),
      status: mapTodoStatus(asString(obj['status'])),
    });
  }
  return steps;
}

function analyzeClaudeEditStats(
  toolLower: string,
  input: JsonObject,
): { readonly addedLines: number; readonly removedLines: number; readonly changedSymbols: readonly string[] } | undefined {
  if (toolLower === 'edit' || toolLower === 'edit_file' || toolLower === 'str_replace') {
    const oldText = asString(input['old_string']) ?? asString(input['oldText']);
    const newText = asString(input['new_string']) ?? asString(input['newText']);
    if (oldText === undefined && newText === undefined) return undefined;
    return analyzeCodeEdit(oldText, newText);
  }
  if (toolLower === 'multiedit' || toolLower === 'multi_edit') {
    const edits = asArray(input['edits']);
    if (edits === undefined || edits.length === 0) return undefined;
    let addedLines = 0;
    let removedLines = 0;
    const symbols: string[] = [];
    let matched = false;
    for (const rawEdit of edits) {
      const hunk = asObject(rawEdit);
      if (hunk === undefined) continue;
      const oldText = asString(hunk['old_string']) ?? asString(hunk['oldText']);
      const newText = asString(hunk['new_string']) ?? asString(hunk['newText']);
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
  if (toolLower === 'write' || toolLower === 'write_file') {
    const content = asString(input['content']) ?? asString(input['file_text']);
    if (content === undefined) return undefined;
    return analyzeCodeEdit(undefined, content);
  }
  return undefined;
}

function pickTargetPath(input: JsonObject): string | undefined {
  for (const key of ['file_path', 'path', 'filePath', 'notebook_path', 'target_file', 'file']) {
    const val = nonEmptyString(asString(input[key]));
    if (val !== undefined) return val;
  }
  return undefined;
}

function pickReadRange(input: JsonObject): string | undefined {
  const offset = asNumber(input['offset'] ?? input['start_line']);
  const limit = asNumber(input['limit'] ?? input['max_lines']);
  if (offset !== undefined && limit !== undefined) {
    return `L${offset}-${offset + Math.max(limit - 1, 0)}`;
  }
  if (offset !== undefined) return `L${offset}+`;
  if (limit !== undefined) return `L1-${limit}`;
  return undefined;
}

function mapClaudeStopReason(
  rawStopReason: string | undefined,
  isApiError: boolean,
): string | undefined {
  if (isApiError) return 'error';
  if (rawStopReason === undefined) return undefined;
  if (rawStopReason === 'end_turn' || rawStopReason === 'stop_sequence') return 'stop';
  if (rawStopReason === 'max_tokens') return 'length';
  return rawStopReason;
}

export function inspectClaudeSourcePath(sourcePath: string | undefined): {
  readonly isSubagentFile: boolean;
  readonly sessionId: string;
  readonly parentSession?: string;
} {
  if (sourcePath === undefined || sourcePath.length === 0 || sourcePath === '<memory>') {
    return { isSubagentFile: false, sessionId: 'unknown-claude-session' };
  }
  const normalized = sourcePath.replace(/\\/gu, '/');
  const subagentMatch = SUBAGENT_PATH_PATTERN.exec(normalized);
  if (subagentMatch !== null) {
    const parentUuid = subagentMatch[1] ?? '';
    const agentStem = subagentMatch[2] ?? '';
    return {
      isSubagentFile: true,
      sessionId: `${parentUuid}:${agentStem}`,
      parentSession: parentUuid,
    };
  }
  const stem = path.basename(sourcePath, '.jsonl');
  return {
    isSubagentFile: false,
    sessionId: stem.length > 0 ? stem : 'unknown-claude-session',
  };
}

export class ClaudeCodeSessionParser {
  private readonly classifyAction: (tool: string, args?: Record<string, unknown>) => ActionCategory;
  private readonly normalizeFingerprint: (text: string) => string;
  private readonly sourcePath: string;
  private readonly isSubagentFile: boolean;

  private sessionId: string;
  private cwd = '';
  private parentSession: string | undefined;
  private metaEmitted = false;

  private previousFactId: string | null = null;
  private lastTs = 0;
  private lineCounter = 0;
  private callSeq = 0;
  private static readonly MAX_SEEN_FACT_IDS = 4096;
  private readonly seenFactIds = new Set<string>();
  private readonly seenToolUseIds = new Set<string>();
  /** Maps `message.id` -> whether an `assistant_note` carrying usage has already been emitted. */
  private readonly seenAssistantMessageUsage = new Map<string, boolean>();
  private readonly pendingCalls = new Map<string, PendingCall>();
  private readonly silentStateToolIds = new Set<string>();
  private taskCounter = 0;
  private readonly tasksMap = new Map<string, { title: string; status: PlanStepStatus }>();
  private readonly pendingTaskCreateIds = new Map<string, string>();

  constructor(config?: ClaudeCodeSessionParserConfig) {
    this.classifyAction = config?.classifyAction ?? domainClassifyAction;
    this.normalizeFingerprint = config?.normalizeErrorFingerprint ?? domainNormalizeErrorFingerprint;
    this.sourcePath = config?.sourcePath ?? '<memory>';

    const pathInfo = inspectClaudeSourcePath(this.sourcePath);
    this.isSubagentFile = pathInfo.isSubagentFile;
    this.sessionId = pathInfo.sessionId;
    this.parentSession =
      nonEmptyString(config?.parentSessionId) ?? pathInfo.parentSession;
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
      agentType: CLAUDE_CODE_AGENT_TYPE,
      ...(this.parentSession !== undefined ? { parentSession: this.parentSession } : {}),
    };
  }

  feed(content: string): ClaudeFeedResult {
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

    type QueuedToolEmission =
      | {
          readonly kind: 'plan_updated';
          readonly lineNo: number;
          readonly ts: number;
          readonly steps: readonly PlanStepItem[];
          readonly stepIds?: readonly string[];
          readonly sourceTool?: string;
          readonly deletedStepIds?: readonly string[];
        }
      | {
          readonly kind: 'action_started';
          readonly lineNo: number;
          readonly ts: number;
          readonly fact: Omit<ActionStartedFact, 'id' | 'parentId'>;
        };

    interface PendingAssistantGroup {
      readonly messageId: string | undefined;
      readonly firstLineNo: number;
      readonly firstTs: number;
      lastTs: number;
      model: string | undefined;
      isApiError: boolean;
      errorMessage: string | undefined;
      stopReason: string | undefined;
      readonly textChunks: string[];
      hasThinking: boolean;
      thinkingLength: number;
      hasAnyToolUseBlock: boolean;
      hasUsage: boolean;
      outputTokens: number | undefined;
      totalTokens: number | undefined;
      uncachedInputTokens: number | undefined;
      cacheReadTokens: number | undefined;
      cacheWriteTokens: number | undefined;
      readonly queuedTools: QueuedToolEmission[];
      emittedToolCallsInMsg: number;
    }

    let pendingAssistant: PendingAssistantGroup | undefined;

    const flushPendingAssistant = (): void => {
      const group = pendingAssistant;
      if (group === undefined) return;
      pendingAssistant = undefined;

      const joinedText = group.textChunks.join('\n').trim();
      const isEmptySynthetic =
        group.model === '<synthetic>' &&
        joinedText.length === 0 &&
        !group.hasAnyToolUseBlock &&
        !group.hasThinking &&
        !group.hasUsage &&
        !group.isApiError;
      if (isEmptySynthetic) {
        return;
      }

      const prevEmittedUsage =
        group.messageId !== undefined
          ? this.seenAssistantMessageUsage.get(group.messageId)
          : undefined;
      const shouldEmitNote =
        prevEmittedUsage === undefined || (!prevEmittedUsage && group.hasUsage);

      if (shouldEmitNote) {
        ensureMetaBeforeFact(group.firstTs);
        const note: AssistantNoteFact = {
          kind: 'assistant_note',
          id: this.uniqueId(`${this.sessionId}:l${group.firstLineNo}:note`),
          parentId: this.previousFactId,
          ts: group.lastTs,
          text: joinedText.length > 0 ? summarize(joinedText, NOTE_TEXT_LIMIT) : '',
          hasThinking: group.hasThinking,
          ...(group.stopReason !== undefined ? { stopReason: group.stopReason } : {}),
          ...(group.model !== undefined ? { model: group.model } : {}),
          provider: 'anthropic',
          ...(group.errorMessage !== undefined ? { errorMessage: group.errorMessage } : {}),
          ...(group.thinkingLength > 0 ? { thinkingLength: group.thinkingLength } : {}),
          ...(group.emittedToolCallsInMsg > 0
            ? { toolCallCount: group.emittedToolCallsInMsg }
            : {}),
          ...(group.outputTokens !== undefined ? { outputTokens: group.outputTokens } : {}),
          ...(group.totalTokens !== undefined ? { totalTokens: group.totalTokens } : {}),
          ...(group.uncachedInputTokens !== undefined
            ? { uncachedInputTokens: group.uncachedInputTokens }
            : {}),
          ...(group.cacheReadTokens !== undefined
            ? { cacheReadTokens: group.cacheReadTokens }
            : {}),
          ...(group.cacheWriteTokens !== undefined
            ? { cacheWriteTokens: group.cacheWriteTokens }
            : {}),
        };
        pushFact(note);
        if (group.messageId !== undefined) {
          this.seenAssistantMessageUsage.set(group.messageId, group.hasUsage);
        }
      }

      for (const item of group.queuedTools) {
        ensureMetaBeforeFact(item.ts);
        if (item.kind === 'plan_updated') {
          pushFact({
            kind: 'plan_updated',
            id: this.uniqueId(`${this.sessionId}:l${item.lineNo}:plan`),
            parentId: this.previousFactId,
            ts: item.ts,
            steps: [...item.steps],
            ...(item.stepIds === undefined ? {} : { stepIds: [...item.stepIds] }),
            ...(item.sourceTool === undefined ? {} : { sourceTool: item.sourceTool }),
            ...(item.deletedStepIds === undefined ? {} : { deletedStepIds: [...item.deletedStepIds] }),
          });
        } else {
          pushFact({
            ...item.fact,
            id: this.uniqueId(`${this.sessionId}:l${item.lineNo}:call`),
            parentId: this.previousFactId,
          });
        }
      }
    };

    for (const rawLine of content.split('\n')) {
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

      // Only skip isSidechain inside main session files; subagents/agent-*.jsonl files
      // mark all of their own entries with isSidechain === true.
      if (!this.isSubagentFile && d['isSidechain'] === true) {
        continue;
      }

      if (!this.isSubagentFile) {
        const lineSessionId = nonEmptyString(asString(d['sessionId']));
        if (lineSessionId !== undefined && !this.metaEmitted) {
          this.sessionId = lineSessionId;
        }
      }

      if (this.cwd.length === 0) {
        const lineCwd = nonEmptyString(asString(d['cwd']));
        if (lineCwd !== undefined) {
          this.cwd = lineCwd;
        }
      }

      const type = asString(d['type']);
      if (type === undefined) continue;

      if (type === 'attachment') {
        const att = asObject(d['attachment']);
        const snap = asObject(att?.['snapshot']);
        if (this.cwd.length === 0) {
          const workDir = nonEmptyString(asString(snap?.['workingDirectory']));
          if (workDir !== undefined) this.cwd = workDir;
        }
        continue;
      }

      if (NOISE_TYPES.has(type)) continue;

      const ts = toEpochMs(d['timestamp'], this.lastTs);
      this.lastTs = Math.max(this.lastTs, ts);

      // Claude Code `type === 'summary'` nodes are session title / resume metadata, not context compactions.
      if (type === 'summary') {
        continue;
      }

      if (type !== 'assistant') {
        flushPendingAssistant();
      }

      if (type === 'system') {
        const subtype = asString(d['subtype']);
        if (subtype === 'compact_boundary') {
          ensureMetaBeforeFact(ts);
          const compactMeta = asObject(d['compactMetadata']);
          const tokensBefore = asNumber(
            compactMeta?.['preTokens'] ?? d['preTokens'] ?? d['tokensBefore'],
          );
          const summaryText =
            nonEmptyString(asString(d['content'])) ??
            nonEmptyString(asString(d['summary']));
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
          continue;
        }

        if (subtype === 'turn_duration' || subtype === 'stop_hook_summary') {
          ensureMetaBeforeFact(ts);
          const idle: LifecycleFact = {
            kind: 'lifecycle',
            id: this.uniqueId(`${this.sessionId}:l${lineNo}:idle`),
            parentId: this.previousFactId,
            ts,
            state: 'idle',
          };
          pushFact(idle);
        }
        continue;
      }

      const msg = asObject(d['message']);
      if (msg === undefined) continue;

      if (type === 'user') {
        const content = msg['content'];
        const toolUseResult = asObject(d['toolUseResult']);

        // 1) Process tool_result blocks
        const contentBlocks = asArray(content);
        if (contentBlocks !== undefined) {
          for (const rawBlock of contentBlocks) {
            const block = asObject(rawBlock);
            if (block === undefined || asString(block['type']) !== 'tool_result') continue;

            const callId = nonEmptyString(asString(block['tool_use_id'])) ?? '';
            if (callId.length === 0) continue;

            const provisionalTaskId = this.pendingTaskCreateIds.get(callId);
            if (provisionalTaskId !== undefined) {
              this.pendingTaskCreateIds.delete(callId);
              const resultTask = asObject(toolUseResult?.['task']);
              const rawResultId = resultTask?.['id'];
              let actualTaskId =
                typeof rawResultId === 'number'
                  ? String(rawResultId)
                  : nonEmptyString(asString(rawResultId));
              if (actualTaskId === undefined) {
                const match = /Task\s+#(\d+)\s+created/iu.exec(
                  extractTextFromBlocks(block['content']),
                );
                if (match?.[1] !== undefined) actualTaskId = match[1];
              }
              if (
                actualTaskId !== undefined &&
                actualTaskId !== provisionalTaskId &&
                !this.tasksMap.has(actualTaskId)
              ) {
                const rekeyed = new Map<string, { title: string; status: PlanStepStatus }>();
                for (const [k, v] of this.tasksMap.entries()) {
                  rekeyed.set(k === provisionalTaskId ? actualTaskId : k, v);
                }
                this.tasksMap.clear();
                for (const [k, v] of rekeyed.entries()) {
                  this.tasksMap.set(k, v);
                }
                const numericId = Number(actualTaskId);
                if (Number.isFinite(numericId)) {
                  this.taskCounter = Math.max(this.taskCounter, numericId);
                }
              }
            }

            if (this.silentStateToolIds.has(callId)) {
              this.silentStateToolIds.delete(callId);
              continue;
            }

            ensureMetaBeforeFact(ts);
            const pending = this.pendingCalls.get(callId);
            if (pending !== undefined) this.pendingCalls.delete(callId);
            const tool = pending?.tool ?? 'unknown';

            const isError =
              Boolean(block['is_error']) || toolUseResult?.['interrupted'] === true;

            const blockText = extractTextFromBlocks(block['content']).trim();
            const stderr = nonEmptyString(asString(toolUseResult?.['stderr']));
            const stdout = nonEmptyString(asString(toolUseResult?.['stdout']));

            let resultText = blockText;
            if (resultText.length === 0) {
              const fallbackParts = [stderr, stdout].filter(
                (v): v is string => v !== undefined,
              );
              resultText = fallbackParts.join('\n');
            } else if (isError && stderr !== undefined && !resultText.includes(stderr)) {
              resultText = `${resultText}\n${stderr}`;
            }

            const durationMs =
              asNumber(toolUseResult?.['durationMs']) ??
              (pending !== undefined ? Math.max(0, ts - pending.startedAt) : undefined);

            const errorSummary = isError
              ? summarize(
                  resultText.length > 0 ? resultText : `Tool ${tool} failed`,
                  ERROR_SUMMARY_LIMIT,
                )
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
          }
        }

        // 2) Process genuine human prompt text
        const rawUserText = extractTextFromBlocks(content);
        const cleanedPrompt = cleanClaudeUserPrompt(rawUserText);
        const imageCount = countImageBlocks(content);
        if (cleanedPrompt.length > 0 || imageCount > 0) {
          ensureMetaBeforeFact(ts);
          const prompt: UserPromptFact = {
            kind: 'user_prompt',
            id: this.uniqueId(`${this.sessionId}:l${lineNo}:prompt`),
            parentId: this.previousFactId,
            ts,
            text: cleanedPrompt.length > 0 ? cleanedPrompt : '[图片]',
            ...(imageCount > 0 ? { imageCount } : {}),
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

      if (type === 'assistant') {
        const messageId = nonEmptyString(asString(msg['id']));
        if (
          pendingAssistant !== undefined &&
          (messageId === undefined || pendingAssistant.messageId !== messageId)
        ) {
          flushPendingAssistant();
        }

        const model = nonEmptyString(asString(msg['model']));
        const content = msg['content'];
        const usage = asObject(msg['usage']);
        const isApiError = d['isApiErrorMessage'] === true;

        const outputTokens = asNumber(usage?.['output_tokens']);
        const inputTokensRaw = asNumber(usage?.['input_tokens']);
        const cacheReadTokensRaw = asNumber(usage?.['cache_read_input_tokens']);
        const cacheCreationTokensRaw = asNumber(usage?.['cache_creation_input_tokens']);
        const inputTokens = inputTokensRaw ?? 0;
        const cacheReadTokensVal = cacheReadTokensRaw ?? 0;
        const cacheWriteTokensVal = cacheCreationTokensRaw ?? 0;
        const hasUsage =
          outputTokens !== undefined ||
          inputTokens > 0 ||
          cacheReadTokensVal > 0 ||
          cacheWriteTokensVal > 0;
        const totalTokens = hasUsage
          ? inputTokens + cacheReadTokensVal + cacheWriteTokensVal + (outputTokens ?? 0)
          : undefined;
        const hasPromptTelemetry =
          inputTokensRaw !== undefined ||
          cacheReadTokensRaw !== undefined ||
          cacheCreationTokensRaw !== undefined;
        const uncachedInputTokens = hasPromptTelemetry
          ? Math.max(0, Math.round((inputTokensRaw ?? 0) + (cacheCreationTokensRaw ?? 0)))
          : undefined;
        const cacheReadTokens = hasPromptTelemetry
          ? Math.max(0, Math.round(cacheReadTokensRaw ?? 0))
          : undefined;
        const cacheWriteTokens =
          cacheCreationTokensRaw !== undefined
            ? Math.max(0, Math.round(cacheCreationTokensRaw))
            : undefined;

        const contentBlocks = asArray(content);
        const lineTextChunks: string[] = [];
        let lineHasThinking = false;
        let lineThinkingLength = 0;
        let lineHasAnyToolUseBlock = false;
        const lineQueuedTools: QueuedToolEmission[] = [];
        let lineEmittedToolCalls = 0;

        if (typeof content === 'string') {
          if (content.length > 0) lineTextChunks.push(content);
        } else if (contentBlocks !== undefined) {
          for (const rawBlock of contentBlocks) {
            const block = asObject(rawBlock);
            if (block === undefined) continue;
            const bType = asString(block['type']);

            if (bType === 'text') {
              const t = asString(block['text']);
              if (t !== undefined && t.length > 0) lineTextChunks.push(t);
              continue;
            }

            if (bType === 'thinking') {
              lineHasThinking = true;
              const thinkingText =
                asString(block['thinking']) ?? asString(block['text']) ?? '';
              lineThinkingLength += thinkingText.trim().length;
              continue;
            }

            if (bType === 'tool_use') {
              lineHasAnyToolUseBlock = true;
              const rawId = nonEmptyString(asString(block['id']));
              if (rawId !== undefined && this.seenToolUseIds.has(rawId)) {
                continue;
              }
              if (rawId !== undefined) {
                this.seenToolUseIds.add(rawId);
              }
              const callId = rawId ?? `call_${this.callSeq}`;
              this.callSeq += 1;

              const tool = nonEmptyString(asString(block['name'])) ?? 'unknown';
              const toolLower = tool.trim().toLowerCase();
              const input = asObject(block['input']) ?? {};

              if (toolLower === 'todowrite' || toolLower === 'todo_write') {
                this.silentStateToolIds.add(callId);
                const steps = parseTodoWriteSteps(input);
                if (steps.length > 0) {
                  lineQueuedTools.push({
                    kind: 'plan_updated',
                    lineNo,
                    ts,
                    steps,
                    sourceTool: tool,
                  });
                }
                continue;
              }

              if (toolLower === 'tasklist' || toolLower === 'taskget') {
                this.silentStateToolIds.add(callId);
                continue;
              }

              if (toolLower === 'taskcreate') {
                this.silentStateToolIds.add(callId);
                this.taskCounter += 1;
                const taskId = String(this.taskCounter);
                const rawTitle =
                  nonEmptyString(asString(input['subject'])) ??
                  nonEmptyString(asString(input['title'])) ??
                  nonEmptyString(asString(input['description']));
                if (rawTitle !== undefined) {
                  this.tasksMap.set(taskId, {
                    title: summarize(rawTitle, PLAN_STEP_TITLE_LIMIT),
                    status: mapTodoStatus(asString(input['status'])),
                  });
                  this.pendingTaskCreateIds.set(callId, taskId);
                  const snap = this.snapshotTaskStepsWithIds();
                  if (snap.steps.length > 0) {
                    lineQueuedTools.push({
                      kind: 'plan_updated',
                      lineNo,
                      ts,
                      steps: snap.steps,
                      stepIds: snap.stepIds,
                      sourceTool: tool,
                    });
                  }
                }
                continue;
              }

              if (toolLower === 'taskupdate') {
                this.silentStateToolIds.add(callId);
                const rawTaskId = input['taskId'] ?? input['id'];
                const taskId =
                  typeof rawTaskId === 'number'
                    ? String(rawTaskId)
                    : nonEmptyString(asString(rawTaskId));
                const rawStatus = nonEmptyString(asString(input['status']))?.toLowerCase();
                if (taskId !== undefined) {
                  let deletedStepIds: string[] | undefined;
                  if (rawStatus === 'deleted') {
                    this.tasksMap.delete(taskId);
                    deletedStepIds = [taskId];
                  } else {
                    const existing = this.tasksMap.get(taskId);
                    const newTitle =
                      nonEmptyString(asString(input['subject'])) ??
                      nonEmptyString(asString(input['title'])) ??
                      (existing === undefined
                        ? nonEmptyString(asString(input['description']))
                        : undefined);
                    const resolvedTitle =
                      newTitle !== undefined
                        ? summarize(newTitle, PLAN_STEP_TITLE_LIMIT)
                        : existing?.title;
                    const resolvedStatus =
                      rawStatus !== undefined
                        ? mapTodoStatus(rawStatus)
                        : (existing?.status ?? 'pending');
                    if (resolvedTitle !== undefined) {
                      this.tasksMap.set(taskId, {
                        title: resolvedTitle,
                        status: resolvedStatus,
                      });
                    }
                  }
                  const snap = this.snapshotTaskStepsWithIds();
                  if (snap.steps.length > 0 || rawStatus === 'deleted') {
                    lineQueuedTools.push({
                      kind: 'plan_updated',
                      lineNo,
                      ts,
                      steps: snap.steps,
                      stepIds: snap.stepIds,
                      sourceTool: tool,
                      ...(deletedStepIds === undefined ? {} : { deletedStepIds }),
                    });
                  }
                }
                continue;
              }

              lineEmittedToolCalls += 1;
              this.pendingCalls.set(callId, { tool, startedAt: ts });

              const category = this.classifyAction(tool, input);
              const targetPath = pickTargetPath(input);
              const readRange = pickReadRange(input);
              const editStats = analyzeClaudeEditStats(toolLower, input);

              const isShell = toolLower === 'bash' || toolLower === 'monitor';
              const command = isShell
                ? nonEmptyString(asString(input['command']) ?? asString(input['cmd']))
                : undefined;
              const toolSummary = isShell
                ? nonEmptyString(asString(input['description']))
                : undefined;
              const requiresApprovalHint =
                isShell && input['dangerouslyDisableSandbox'] === true;

              const isSubagent = toolLower === 'agent' || toolLower === 'task';
              const subagentName = isSubagent
                ? nonEmptyString(asString(input['subagent_type'])) ??
                  nonEmptyString(asString(input['name'])) ??
                  nonEmptyString(asString(input['description'])) ??
                  'claude-subagent'
                : undefined;
              const rawSubagentTask = isSubagent
                ? nonEmptyString(asString(input['description'])) ??
                  nonEmptyString(asString(input['prompt']))
                : undefined;
              const subagentTask =
                rawSubagentTask !== undefined
                  ? summarize(firstLineOf(rawSubagentTask), SUBAGENT_TASK_LIMIT)
                  : undefined;

              lineQueuedTools.push({
                kind: 'action_started',
                lineNo,
                ts,
                fact: {
                  kind: 'action_started',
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
                },
              });
            }
          }
        }

        const lineJoinedText = lineTextChunks.join('\n').trim();
        const lineStopReason = mapClaudeStopReason(asString(msg['stop_reason']), isApiError);
        const lineRawErr =
          nonEmptyString(asString(d['error'])) ??
          nonEmptyString(asString(msg['error'])) ??
          (isApiError && lineJoinedText.length > 0 ? lineJoinedText : undefined);
        const lineErrorMessage =
          lineRawErr !== undefined ? summarize(lineRawErr, ERROR_SUMMARY_LIMIT) : undefined;

        if (pendingAssistant === undefined) {
          pendingAssistant = {
            messageId,
            firstLineNo: lineNo,
            firstTs: ts,
            lastTs: ts,
            model,
            isApiError,
            errorMessage: lineErrorMessage,
            stopReason: lineStopReason,
            textChunks: [...lineTextChunks],
            hasThinking: lineHasThinking,
            thinkingLength: lineThinkingLength,
            hasAnyToolUseBlock: lineHasAnyToolUseBlock,
            hasUsage,
            outputTokens,
            totalTokens,
            uncachedInputTokens,
            cacheReadTokens,
            cacheWriteTokens,
            queuedTools: [...lineQueuedTools],
            emittedToolCallsInMsg: lineEmittedToolCalls,
          };
        } else {
          pendingAssistant.lastTs = Math.max(pendingAssistant.lastTs, ts);
          if (model !== undefined) pendingAssistant.model = model;
          if (isApiError) pendingAssistant.isApiError = true;
          if (lineErrorMessage !== undefined) pendingAssistant.errorMessage = lineErrorMessage;
          if (lineStopReason !== undefined) pendingAssistant.stopReason = lineStopReason;
          if (lineTextChunks.length > 0) pendingAssistant.textChunks.push(...lineTextChunks);
          if (lineHasThinking) pendingAssistant.hasThinking = true;
          pendingAssistant.thinkingLength += lineThinkingLength;
          if (lineHasAnyToolUseBlock) pendingAssistant.hasAnyToolUseBlock = true;
          if (hasUsage) {
            const shouldOverwriteUsage =
              !pendingAssistant.hasUsage ||
              (outputTokens ?? 0) >= (pendingAssistant.outputTokens ?? 0);
            if (shouldOverwriteUsage) {
              pendingAssistant.hasUsage = true;
              if (outputTokens !== undefined) pendingAssistant.outputTokens = outputTokens;
              if (totalTokens !== undefined) pendingAssistant.totalTokens = totalTokens;
              if (uncachedInputTokens !== undefined) {
                pendingAssistant.uncachedInputTokens = uncachedInputTokens;
              }
              if (cacheReadTokens !== undefined) {
                pendingAssistant.cacheReadTokens = cacheReadTokens;
              }
              if (cacheWriteTokens !== undefined) {
                pendingAssistant.cacheWriteTokens = cacheWriteTokens;
              }
            }
          }
          if (lineQueuedTools.length > 0) {
            pendingAssistant.queuedTools.push(...lineQueuedTools);
          }
          pendingAssistant.emittedToolCallsInMsg += lineEmittedToolCalls;
        }

        if (messageId === undefined) {
          flushPendingAssistant();
        }
      }
    }

    flushPendingAssistant();

    return { events, warnings };
  }

  private snapshotTaskStepsWithIds(): { steps: PlanStepItem[]; stepIds: string[] } {
    const steps: PlanStepItem[] = [];
    const stepIds: string[] = [];
    for (const [id, item] of this.tasksMap.entries()) {
      if (steps.length >= MAX_PLAN_STEPS) break;
      steps.push({ title: item.title, status: item.status });
      stepIds.push(id);
    }
    return { steps, stepIds };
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
    if (this.seenFactIds.size >= ClaudeCodeSessionParser.MAX_SEEN_FACT_IDS) {
      const oldest = this.seenFactIds.values().next().value;
      if (oldest !== undefined) {
        this.seenFactIds.delete(oldest);
      }
    }
    this.seenFactIds.add(id);
  }
}

export function parseClaudeSessionJsonl(
  content: string,
  sourcePath: string,
  options?: ClaudeCodeParserOptions,
): IngestedSessionData {
  const parser = new ClaudeCodeSessionParser({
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
    agentType: CLAUDE_CODE_AGENT_TYPE,
    events: finalEvents,
    warnings,
  };
}
