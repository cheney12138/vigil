// ============================================================================
// WorkBuddy Session JSONL → canonical FactEvent[] 解析内核
//
// 支持主会话（~/.workbuddy/projects/<sanitized-cwd>/<sessionId>.jsonl）与
// 子会话（~/.workbuddy/projects/<sanitized-cwd>/<parentSessionId>/subagents/agent-<id>.jsonl）。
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

export const WORKBUDDY_AGENT_TYPE = 'workbuddy';

const ERROR_SUMMARY_LIMIT = 240;
const NOTE_TEXT_LIMIT = 600;
const SUBAGENT_TASK_LIMIT = 120;
const PLAN_STEP_TITLE_LIMIT = 120;
const MAX_PLAN_STEPS = 20;
const MAX_CHANGED_SYMBOLS = 6;

const NOISE_TYPES: ReadonlySet<string> = new Set([
  'file-history-snapshot',
  'ai-title',
]);

const SUBAGENT_PATH_PATTERN = /\/([^/]+)\/subagents\/(agent-[^/.]+)\.jsonl$/u;

const USER_QUERY_TAG_RE = /<user_query(?:\s[^>]*)?>([\s\S]*?)<\/user_query>/iu;

const SYNTHETIC_USER_XML_PATTERNS: readonly RegExp[] = [
  /<system-reminder(?:\s[^>]*)?>[\s\S]*?<\/system-reminder>/giu,
  /<local-command-[a-z0-9_-]*(?:\s[^>]*)?>[\s\S]*?<\/local-command-[a-z0-9_-]*>/giu,
  /<task-notification(?:\s[^>]*)?>[\s\S]*?<\/task-notification>/giu,
  /<(?:user_info|identity_context|product_identity|project_context|project_layout|connector-status|current_time|craft_mode|panel_tabs|additional_data|memory_and_skills_reminder|manually_attached_skills|image_local_path|conversation_history_summary)(?:\s[^>]*)?>[\s\S]*?<\/(?:user_info|identity_context|product_identity|project_context|project_layout|connector-status|current_time|craft_mode|panel_tabs|additional_data|memory_and_skills_reminder|manually_attached_skills|image_local_path|conversation_history_summary)>/giu,
];

const SYNTHETIC_USER_PREFIX_PATTERN =
  /^<(?:system-reminder|local-command-[a-z0-9_-]*|task-notification)\b/iu;

export interface WorkBuddyParserOptions {
  classifyAction?: (tool: string, args?: Record<string, unknown>) => ActionCategory;
  normalizeErrorFingerprint?: (text: string) => string;
  parentSessionId?: string;
  initialCwd?: string;
}

export interface WorkBuddySessionParserConfig extends WorkBuddyParserOptions {
  readonly sourcePath?: string;
  readonly initialModel?: string;
}

export interface WorkBuddyFeedResult {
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

function parseJsonObject(raw: unknown): JsonObject | undefined {
  if (asObject(raw) !== undefined) return raw as JsonObject;
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{')) return undefined;
  try {
    return asObject(JSON.parse(trimmed) as unknown);
  } catch {
    return undefined;
  }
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
    if (type === 'input_text' || type === 'output_text' || type === 'text') {
      const text = asString(obj['text']);
      if (text !== undefined && text.length > 0) parts.push(text);
    }
  }
  return parts.join('\n');
}

function cleanWorkBuddyUserPrompt(raw: string): string {
  const queryMatch = USER_QUERY_TAG_RE.exec(raw);
  if (queryMatch !== null && queryMatch[1] !== undefined) {
    const inner = queryMatch[1].trim();
    if (inner.length > 0) {
      return inner;
    }
  }
  let cleaned = raw;
  for (const pattern of SYNTHETIC_USER_XML_PATTERNS) {
    cleaned = cleaned.replace(pattern, '');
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

function parseTodoWriteSteps(args: JsonObject): PlanStepItem[] {
  const todos = asArray(args['newTodos']) ?? asArray(args['todos']);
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

function analyzeWorkBuddyEditStats(
  toolLower: string,
  args: JsonObject,
): { readonly addedLines: number; readonly removedLines: number; readonly changedSymbols: readonly string[] } | undefined {
  if (toolLower === 'edit' || toolLower === 'edit_file' || toolLower === 'str_replace') {
    const oldText = asString(args['old_string']) ?? asString(args['oldText']);
    const newText = asString(args['new_string']) ?? asString(args['newText']);
    if (oldText === undefined && newText === undefined) return undefined;
    return analyzeCodeEdit(oldText, newText);
  }
  if (toolLower === 'multiedit' || toolLower === 'multi_edit') {
    const edits = asArray(args['edits']);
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
    const content = asString(args['content']) ?? asString(args['file_text']);
    if (content === undefined) return undefined;
    return analyzeCodeEdit(undefined, content);
  }
  return undefined;
}

function pickTargetPath(args: JsonObject): string | undefined {
  for (const key of ['file_path', 'filePath', 'path', 'notebook_path', 'target_file', 'file']) {
    const val = nonEmptyString(asString(args[key]));
    if (val !== undefined) return val;
  }
  return undefined;
}

function pickReadRange(args: JsonObject): string | undefined {
  const offset = asNumber(args['offset'] ?? args['start_line']);
  const limit = asNumber(args['limit'] ?? args['max_lines']);
  if (offset !== undefined && limit !== undefined) {
    return `L${offset}-${offset + Math.max(limit - 1, 0)}`;
  }
  if (offset !== undefined) return `L${offset}+`;
  if (limit !== undefined) return `L1-${limit}`;
  return undefined;
}

function extractResultTextAndMeta(
  rawOutput: unknown,
  providerData: JsonObject | undefined,
): {
  readonly text: string;
  readonly exitCode?: number;
  readonly isError: boolean;
  readonly taskId?: string;
} {
  const candidate =
    (typeof rawOutput === 'string' && rawOutput.length === 0 ? undefined : rawOutput) ??
    providerData?.['toolResult'];
  let text = '';
  let exitCode = asNumber(providerData?.['exitCode'] ?? providerData?.['exit_code']);
  let isError = Boolean(providerData?.['error']);
  let taskId: string | undefined;

  const inspectObj = (obj: JsonObject): void => {
    const objExit = asNumber(obj['exitCode'] ?? obj['exit_code']);
    if (exitCode === undefined && objExit !== undefined) exitCode = objExit;
    if (obj['isError'] === true || obj['is_error'] === true) isError = true;
    const taskObj = asObject(obj['task']);
    if (taskObj !== undefined) {
      const tid = taskObj['id'];
      taskId = typeof tid === 'number' ? String(tid) : nonEmptyString(asString(tid));
    }

    const directOutput = asString(obj['output']);
    const stdout = nonEmptyString(asString(obj['stdout']));
    const stderr = nonEmptyString(asString(obj['stderr']));
    const message = nonEmptyString(asString(obj['message']));
    const contentText = extractTextFromBlocks(obj['content']).trim();

    if (directOutput !== undefined && directOutput.length > 0) {
      text = directOutput;
    } else if (contentText.length > 0) {
      text = contentText;
    } else {
      const parts = [stderr, stdout, message].filter((v): v is string => v !== undefined);
      text = parts.length > 0 ? parts.join('\n') : JSON.stringify(obj);
    }
  };

  if (typeof candidate === 'string') {
    const parsedObj = parseJsonObject(candidate);
    if (parsedObj !== undefined) {
      inspectObj(parsedObj);
    } else {
      text = candidate;
    }
  } else if (Array.isArray(candidate)) {
    text = extractTextFromBlocks(candidate);
  } else {
    const obj = asObject(candidate);
    if (obj !== undefined) {
      inspectObj(obj);
    }
  }

  if (text.length === 0) {
    const fallbackErr =
      nonEmptyString(asString(providerData?.['error'])) ??
      nonEmptyString(asString(asObject(providerData?.['error'])?.['message']));
    if (fallbackErr !== undefined) text = fallbackErr;
  }

  if (exitCode === undefined && text.length > 0) {
    const exitMatch =
      /^Exit code:\s*(-?\d+)/imu.exec(text) ??
      /Process exited with code\s+(-?\d+)/imu.exec(text);
    if (exitMatch?.[1] !== undefined) {
      const parsed = Number(exitMatch[1]);
      if (Number.isFinite(parsed)) exitCode = parsed;
    }
  }

  if (exitCode !== undefined && exitCode !== 0) {
    isError = true;
  }

  if (taskId === undefined && text.length > 0) {
    const match = /Task\s+#(\d+)\s+created/iu.exec(text);
    if (match?.[1] !== undefined) taskId = match[1];
  }

  return {
    text,
    ...(exitCode !== undefined ? { exitCode } : {}),
    isError,
    ...(taskId !== undefined ? { taskId } : {}),
  };
}

export function inspectWorkBuddySourcePath(sourcePath: string | undefined): {
  readonly isSubagentFile: boolean;
  readonly sessionId: string;
  readonly parentSession?: string;
} {
  if (sourcePath === undefined || sourcePath.length === 0 || sourcePath === '<memory>') {
    return { isSubagentFile: false, sessionId: 'unknown-workbuddy-session' };
  }
  const normalized = sourcePath.replace(/\\/gu, '/');
  const subagentMatch = SUBAGENT_PATH_PATTERN.exec(normalized);
  if (subagentMatch !== null) {
    const parentId = subagentMatch[1] ?? '';
    const agentStem = subagentMatch[2] ?? '';
    return {
      isSubagentFile: true,
      sessionId: `${parentId}:${agentStem}`,
      parentSession: parentId,
    };
  }
  const stem = path.basename(sourcePath, '.jsonl');
  return {
    isSubagentFile: false,
    sessionId: stem.length > 0 ? stem : 'unknown-workbuddy-session',
  };
}

export class WorkBuddySessionParser {
  private readonly classifyAction: (tool: string, args?: Record<string, unknown>) => ActionCategory;
  private readonly normalizeFingerprint: (text: string) => string;
  private readonly sourcePath: string;
  private readonly isSubagentFile: boolean;

  private sessionId: string;
  private cwd: string;
  private parentSession: string | undefined;
  private currentModel: string | undefined;
  private metaEmitted = false;

  private previousFactId: string | null = null;
  private lastTs = 0;
  private lineCounter = 0;
  private callSeq = 0;
  private static readonly MAX_SEEN_FACT_IDS = 4096;
  private readonly seenFactIds = new Set<string>();
  private readonly seenCallIds = new Set<string>();
  private readonly pendingCalls = new Map<string, PendingCall>();
  private readonly silentStateCallIds = new Set<string>();

  private hasThinkingInTurn = false;
  private thinkingLengthInTurn = 0;
  private turnToolCallCount = 0;

  private taskCounter = 0;
  private readonly tasksMap = new Map<string, { title: string; status: PlanStepStatus }>();
  private readonly pendingTaskCreateIds = new Map<string, string>();

  constructor(config?: WorkBuddySessionParserConfig) {
    this.classifyAction = config?.classifyAction ?? domainClassifyAction;
    this.normalizeFingerprint =
      config?.normalizeErrorFingerprint ?? domainNormalizeErrorFingerprint;
    this.sourcePath = config?.sourcePath ?? '<memory>';

    const pathInfo = inspectWorkBuddySourcePath(this.sourcePath);
    this.isSubagentFile = pathInfo.isSubagentFile;
    this.sessionId = pathInfo.sessionId;
    this.cwd = nonEmptyString(config?.initialCwd) ?? '';
    this.parentSession =
      nonEmptyString(config?.parentSessionId) ?? pathInfo.parentSession;
    this.currentModel = nonEmptyString(config?.initialModel);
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

  get knownModel(): string | undefined {
    return this.currentModel;
  }

  get lastTimestamp(): number {
    return this.lastTs;
  }

  get isMetaEmitted(): boolean {
    return this.metaEmitted;
  }

  backfillContext(cwd?: string, model?: string): void {
    if (this.cwd.length === 0) {
      const nextCwd = nonEmptyString(cwd);
      if (nextCwd !== undefined) this.cwd = nextCwd;
    }
    if (this.currentModel === undefined) {
      const nextModel = nonEmptyString(model);
      if (nextModel !== undefined) this.currentModel = nextModel;
    }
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
      agentType: WORKBUDDY_AGENT_TYPE,
      ...(this.parentSession !== undefined ? { parentSession: this.parentSession } : {}),
    };
  }

  feed(content: string): WorkBuddyFeedResult {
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

      if (this.cwd.length === 0) {
        const lineCwd = nonEmptyString(asString(d['cwd']));
        if (lineCwd !== undefined) this.cwd = lineCwd;
      }

      if (this.parentSession === undefined) {
        const parent =
          nonEmptyString(asString(d['parentSessionId'])) ??
          nonEmptyString(asString(d['parentSession']));
        if (parent !== undefined) this.parentSession = parent;
      }

      const type = asString(d['type']);
      if (type === undefined) continue;
      if (NOISE_TYPES.has(type)) continue;

      const ts = toEpochMs(d['timestamp'] ?? d['ts'] ?? d['createdAt'], this.lastTs);
      this.lastTs = Math.max(this.lastTs, ts);

      if (type === 'session-meta') {
        if (!this.isSubagentFile && !this.metaEmitted) {
          const sid =
            nonEmptyString(asString(d['sessionId'])) ?? nonEmptyString(asString(d['id']));
          if (sid !== undefined) this.sessionId = sid;
        }
        const metaObj = asObject(d['meta']);
        const metaModel =
          nonEmptyString(asString(d['model'])) ?? nonEmptyString(asString(metaObj?.['model']));
        if (metaModel !== undefined) this.currentModel = metaModel;
        // Touch meta['codebuddy.ai/sessionTitle'] safely if present (reserved for metadata).
        void asString(metaObj?.['codebuddy.ai/sessionTitle']);

        if (!this.metaEmitted) {
          pushFact(this.buildSessionMeta(ts));
        }
        continue;
      }

      if (!this.isSubagentFile && !this.metaEmitted) {
        const lineSid = nonEmptyString(asString(d['sessionId']));
        if (lineSid !== undefined) this.sessionId = lineSid;
      }

      if (type === 'reasoning') {
        this.hasThinkingInTurn = true;
        const reasoningText =
          asString(d['content']) ??
          asString(d['rawContent']) ??
          extractTextFromBlocks(d['content'] ?? d['rawContent']);
        if (reasoningText.length > 0) {
          this.thinkingLengthInTurn += reasoningText.trim().length;
        }
        continue;
      }

      if (type === 'message') {
        const providerData = asObject(d['providerData']);
        const msgObj = asObject(d['message']);

        const model =
          nonEmptyString(asString(providerData?.['model'])) ??
          nonEmptyString(asString(providerData?.['requestModelName'])) ??
          nonEmptyString(asString(providerData?.['requestModelId'])) ??
          nonEmptyString(asString(msgObj?.['model'])) ??
          nonEmptyString(asString(d['model']));
        if (model !== undefined) {
          this.currentModel = model;
        }

        const rawContent = d['content'] ?? msgObj?.['content'];
        const text = extractTextFromBlocks(rawContent);

        if (
          providerData?.['isCompacted'] === true ||
          providerData?.['isSummary'] === true
        ) {
          ensureMetaBeforeFact(ts);
          const tokensBefore = asNumber(
            providerData['tokensBefore'] ?? providerData['preTokens'],
          );
          const compaction: CompactionFact = {
            kind: 'compaction',
            id: this.uniqueId(`${this.sessionId}:l${lineNo}:compaction`),
            parentId: this.previousFactId,
            ts,
            ...(tokensBefore !== undefined ? { tokensBefore } : {}),
            ...(text.trim().length > 0
              ? { summarySnippet: summarize(text, ERROR_SUMMARY_LIMIT) }
              : {}),
          };
          pushFact(compaction);
          continue;
        }

        if (
          providerData?.['isMeta'] === true ||
          providerData?.['isCompactInternal'] === true
        ) {
          continue;
        }

        const role = asString(d['role']) ?? asString(msgObj?.['role']);

        if (role === 'user') {
          const cleaned = cleanWorkBuddyUserPrompt(text);
          if (cleaned.length === 0) continue;

          ensureMetaBeforeFact(ts);
          this.hasThinkingInTurn = false;
          this.thinkingLengthInTurn = 0;
          this.turnToolCallCount = 0;

          const prompt: UserPromptFact = {
            kind: 'user_prompt',
            id: this.uniqueId(`${this.sessionId}:l${lineNo}:prompt`),
            parentId: this.previousFactId,
            ts,
            text: cleaned,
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
          continue;
        }

        if (role === 'assistant') {
          ensureMetaBeforeFact(ts);
          const usage = asObject(msgObj?.['usage']) ?? asObject(providerData?.['usage']);
          const outputTokens = asNumber(
            usage?.['output_tokens'] ?? usage?.['completion_tokens'],
          );
          const inputTokens =
            asNumber(usage?.['input_tokens'] ?? usage?.['prompt_tokens']) ?? 0;
          const cacheReadTokens = asNumber(usage?.['cache_read_input_tokens']) ?? 0;
          const cacheWriteTokens = asNumber(usage?.['cache_creation_input_tokens']) ?? 0;
          const explicitTotal = asNumber(usage?.['total_tokens']);
          const hasUsage =
            explicitTotal !== undefined ||
            outputTokens !== undefined ||
            inputTokens > 0 ||
            cacheReadTokens > 0 ||
            cacheWriteTokens > 0;
          const totalTokens =
            explicitTotal ??
            (hasUsage
              ? inputTokens + cacheReadTokens + cacheWriteTokens + (outputTokens ?? 0)
              : undefined);

          let hasThinking = this.hasThinkingInTurn;
          let thinkingLength = this.thinkingLengthInTurn;
          const contentArr = asArray(rawContent);
          if (contentArr !== undefined) {
            for (const item of contentArr) {
              const block = asObject(item);
              if (block === undefined || asString(block['type']) !== 'thinking') continue;
              hasThinking = true;
              const t = asString(block['thinking']) ?? asString(block['text']) ?? '';
              thinkingLength += t.trim().length;
            }
          }

          const hasProviderError = Boolean(providerData?.['error']);
          const statusStr = nonEmptyString(asString(d['status']));
          const stopReason =
            providerData?.['isPartialAborted'] === true
              ? 'aborted'
              : hasProviderError
                ? 'error'
                : statusStr === 'completed'
                  ? 'stop'
                  : undefined;

          const rawErr =
            nonEmptyString(asString(providerData?.['error'])) ??
            nonEmptyString(asString(asObject(providerData?.['error'])?.['message'])) ??
            nonEmptyString(asString(providerData?.['errorMessage'])) ??
            nonEmptyString(asString(d['error']));
          const errorMessage =
            rawErr !== undefined ? summarize(rawErr, ERROR_SUMMARY_LIMIT) : undefined;

          const resolvedModel = model ?? this.currentModel;
          const note: AssistantNoteFact = {
            kind: 'assistant_note',
            id: this.uniqueId(`${this.sessionId}:l${lineNo}:note`),
            parentId: this.previousFactId,
            ts,
            text: text.trim().length > 0 ? summarize(text, NOTE_TEXT_LIMIT) : '',
            hasThinking,
            ...(stopReason !== undefined ? { stopReason } : {}),
            ...(resolvedModel !== undefined ? { model: resolvedModel } : {}),
            provider: WORKBUDDY_AGENT_TYPE,
            ...(errorMessage !== undefined ? { errorMessage } : {}),
            ...(thinkingLength > 0 ? { thinkingLength } : {}),
            ...(this.turnToolCallCount > 0 ? { toolCallCount: this.turnToolCallCount } : {}),
            ...(outputTokens !== undefined ? { outputTokens } : {}),
            ...(totalTokens !== undefined ? { totalTokens } : {}),
          };
          pushFact(note);

          this.hasThinkingInTurn = false;
          this.thinkingLengthInTurn = 0;
          this.turnToolCallCount = 0;
          continue;
        }

        continue;
      }

      if (type === 'function_call') {
        const rawCallId = nonEmptyString(
          asString(d['callId'] ?? d['call_id'] ?? d['id']),
        );
        if (rawCallId !== undefined && this.seenCallIds.has(rawCallId)) {
          continue;
        }
        if (rawCallId !== undefined) {
          this.seenCallIds.add(rawCallId);
        }
        const callId = rawCallId ?? `call_${this.callSeq}`;
        this.callSeq += 1;

        const tool = nonEmptyString(asString(d['name'])) ?? 'unknown';
        const toolLower = tool.trim().toLowerCase();
        const args = parseJsonObject(d['arguments'] ?? d['input']) ?? {};

        ensureMetaBeforeFact(ts);

        if (toolLower === 'todowrite' || toolLower === 'todo_write') {
          this.silentStateCallIds.add(callId);
          const steps = parseTodoWriteSteps(args);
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
          continue;
        }

        if (toolLower === 'tasklist' || toolLower === 'taskget') {
          this.silentStateCallIds.add(callId);
          continue;
        }

        if (toolLower === 'taskcreate') {
          this.silentStateCallIds.add(callId);
          this.taskCounter += 1;
          const taskId = String(this.taskCounter);
          const rawTitle =
            nonEmptyString(asString(args['subject'])) ??
            nonEmptyString(asString(args['title'])) ??
            nonEmptyString(asString(args['description']));
          if (rawTitle !== undefined) {
            this.tasksMap.set(taskId, {
              title: summarize(rawTitle, PLAN_STEP_TITLE_LIMIT),
              status: mapTodoStatus(asString(args['status'])),
            });
            this.pendingTaskCreateIds.set(callId, taskId);
            const snap = this.snapshotTaskStepsWithIds();
            if (snap.steps.length > 0) {
              pushFact({
                kind: 'plan_updated',
                id: this.uniqueId(`${this.sessionId}:l${lineNo}:plan`),
                parentId: this.previousFactId,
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
          this.silentStateCallIds.add(callId);
          const rawTaskId = args['taskId'] ?? args['id'];
          const taskId =
            typeof rawTaskId === 'number'
              ? String(rawTaskId)
              : nonEmptyString(asString(rawTaskId));
          const rawStatus = nonEmptyString(asString(args['status']))?.toLowerCase();
          if (taskId !== undefined) {
            let deletedStepIds: string[] | undefined;
            if (rawStatus === 'deleted') {
              this.tasksMap.delete(taskId);
              deletedStepIds = [taskId];
            } else {
              const existing = this.tasksMap.get(taskId);
              const newTitle =
                nonEmptyString(asString(args['subject'])) ??
                nonEmptyString(asString(args['title'])) ??
                (existing === undefined
                  ? nonEmptyString(asString(args['description']))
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
              pushFact({
                kind: 'plan_updated',
                id: this.uniqueId(`${this.sessionId}:l${lineNo}:plan`),
                parentId: this.previousFactId,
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

        this.turnToolCallCount += 1;
        this.pendingCalls.set(callId, { tool, startedAt: ts });

        const category = this.classifyAction(tool, args);
        const targetPath = pickTargetPath(args);
        const readRange = pickReadRange(args);
        const editStats = analyzeWorkBuddyEditStats(toolLower, args);

        const isShell =
          toolLower === 'bash' ||
          toolLower === 'exec_command' ||
          toolLower === 'run_command' ||
          toolLower === 'shell';
        const command = isShell
          ? nonEmptyString(asString(args['command']) ?? asString(args['cmd']))
          : undefined;
        const toolSummary = isShell
          ? nonEmptyString(asString(args['description']))
          : undefined;

        const isSubagent = toolLower === 'agent' || toolLower === 'task';
        const subagentName = isSubagent
          ? nonEmptyString(asString(args['subagent_type'])) ??
            nonEmptyString(asString(args['name'])) ??
            nonEmptyString(asString(args['description'])) ??
            'workbuddy-subagent'
          : undefined;
        const rawSubagentTask = isSubagent
          ? nonEmptyString(asString(args['description'])) ??
            nonEmptyString(asString(args['prompt']))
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
          ...(toolSummary !== undefined ? { toolSummary } : {}),
        };
        pushFact(started);
        continue;
      }

      if (type === 'function_call_result') {
        const callId =
          nonEmptyString(asString(d['callId'] ?? d['call_id'] ?? d['id'])) ?? '';
        if (callId.length === 0) continue;

        const providerData = asObject(d['providerData']);
        const extracted = extractResultTextAndMeta(d['output'], providerData);

        const provisionalTaskId = this.pendingTaskCreateIds.get(callId);
        if (provisionalTaskId !== undefined) {
          this.pendingTaskCreateIds.delete(callId);
          const actualTaskId = extracted.taskId;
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

        if (this.silentStateCallIds.has(callId)) {
          this.silentStateCallIds.delete(callId);
          continue;
        }

        ensureMetaBeforeFact(ts);
        const pending = this.pendingCalls.get(callId);
        if (pending !== undefined) this.pendingCalls.delete(callId);
        const tool = pending?.tool ?? nonEmptyString(asString(d['name'])) ?? 'unknown';

        const isError =
          extracted.isError ||
          d['status'] === 'failed' ||
          d['isError'] === true ||
          d['is_error'] === true;

        const durationMs =
          asNumber(providerData?.['durationMs'] ?? d['durationMs']) ??
          (pending !== undefined ? Math.max(0, ts - pending.startedAt) : undefined);

        const errorSummary = isError
          ? summarize(
              extracted.text.trim().length > 0 ? extracted.text : `Tool ${tool} failed`,
              ERROR_SUMMARY_LIMIT,
            )
          : undefined;
        const errorFingerprint =
          isError && errorSummary !== undefined
            ? this.normalizeFingerprint(errorSummary)
            : undefined;
        const outputSummary = extractVerificationSummary(extracted.text, isError);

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
    if (this.seenFactIds.size >= WorkBuddySessionParser.MAX_SEEN_FACT_IDS) {
      const oldest = this.seenFactIds.values().next().value;
      if (oldest !== undefined) {
        this.seenFactIds.delete(oldest);
      }
    }
    this.seenFactIds.add(id);
  }
}

export function parseWorkBuddySessionJsonl(
  content: string,
  sourcePath: string,
  options?: WorkBuddyParserOptions,
): IngestedSessionData {
  const parser = new WorkBuddySessionParser({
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
    agentType: WORKBUDDY_AGENT_TYPE,
    events: finalEvents,
    warnings,
  };
}
