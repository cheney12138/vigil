// ============================================================================
// Codex CLI Rollout JSONL → canonical FactEvent[] 解析内核
//
// 支持两种调用模式：
// 1. 全量回放：`parseCodexRolloutJsonl(content, sourcePath, options)`
// 2. 流式增量：`new CodexRolloutParser(options).feed(chunk)`
// ============================================================================

import path from 'node:path';

import {
  classifyAction as domainClassifyAction,
  normalizeErrorFingerprint as domainNormalizeErrorFingerprint,
} from '../../domain/action-classifier.js';
import {
  analyzeCodeEdit,
  extractSymbolsFromCode,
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

export const CODEX_AGENT_TYPE = 'codex';

const ERROR_SUMMARY_LIMIT = 240;
const NOTE_TEXT_LIMIT = 600;
const SUBAGENT_TASK_LIMIT = 120;
const PLAN_STEP_TITLE_LIMIT = 120;
const MAX_PLAN_STEPS = 20;

export interface CodexParserOptions {
  classifyAction?: (tool: string, args?: Record<string, unknown>) => ActionCategory;
  normalizeErrorFingerprint?: (text: string) => string;
  parentSessionId?: string;
}

export interface CodexRolloutParserConfig extends CodexParserOptions {
  readonly sourcePath?: string;
  readonly resolveParentSessionId?: (sessionId: string) => string | undefined;
}

export interface CodexFeedResult {
  readonly events: readonly FactEvent[];
  readonly warnings: readonly string[];
}

type JsonObject = Record<string, unknown>;

interface PendingCall {
  readonly tool: string;
  readonly startedAt: number;
}

interface PendingTokenUsage {
  readonly outputTokens?: number;
  readonly totalTokens?: number;
  readonly reasoningTokens?: number;
  readonly uncachedInputTokens?: number;
  readonly cacheReadTokens?: number;
  readonly modelContextWindow?: number;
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

function tryParseJsonObject(raw: unknown): JsonObject | undefined {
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

export function sessionIdFromCodexPath(sourcePath: string | undefined): string {
  if (sourcePath === undefined || sourcePath.length === 0 || sourcePath === '<memory>') {
    return 'unknown-codex-session';
  }
  const stem = path.basename(sourcePath, '.jsonl');
  const uuidMatch = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/iu.exec(stem);
  if (uuidMatch?.[1] !== undefined) return uuidMatch[1];
  return stem.length > 0 ? stem : 'unknown-codex-session';
}

const SYNTHETIC_XML_BLOCK_PATTERNS: readonly RegExp[] = [
  /<environment_context>[\s\S]*?<\/environment_context>/giu,
  /<permissions\s+instructions>[\s\S]*?<\/permissions\s+instructions>/giu,
  /<user_instructions>[\s\S]*?<\/user_instructions>/giu,
  /<instructions>[\s\S]*?<\/instructions>/giu,
  /<collaboration_mode>[\s\S]*?<\/collaboration_mode>/giu,
  /<skills_instructions>[\s\S]*?<\/skills_instructions>/giu,
  /<turn_aborted>[\s\S]*?<\/turn_aborted>/giu,
];

const SYNTHETIC_PREFIX_PATTERN =
  /^<(?:environment_context|permissions\s+instructions|user_instructions|instructions|collaboration_mode|skills_instructions|turn_aborted)\b/iu;

const USER_REQUEST_PATTERN = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/giu;

function cleanCodexUserText(raw: string): string {
  const extractedRequests: string[] = [];
  for (const match of raw.matchAll(USER_REQUEST_PATTERN)) {
    let inner = match[1] ?? '';
    for (const pattern of SYNTHETIC_XML_BLOCK_PATTERNS) {
      inner = inner.replace(pattern, '');
    }
    inner = inner.trim();
    if (inner.length > 0 && !SYNTHETIC_PREFIX_PATTERN.test(inner)) {
      extractedRequests.push(inner);
    }
  }
  if (extractedRequests.length > 0) {
    return extractedRequests.join('\n');
  }

  let cleaned = raw;
  for (const pattern of SYNTHETIC_XML_BLOCK_PATTERNS) {
    cleaned = cleaned.replace(pattern, '');
  }
  cleaned = cleaned.trim();
  if (cleaned.length === 0 || SYNTHETIC_PREFIX_PATTERN.test(cleaned)) {
    return '';
  }
  return cleaned;
}

function extractContentText(content: unknown): string {
  if (typeof content === 'string') return content;
  const arr = asArray(content);
  if (arr === undefined) return '';
  const chunks: string[] = [];
  for (const item of arr) {
    if (typeof item === 'string') {
      chunks.push(item);
      continue;
    }
    const obj = asObject(item);
    if (obj === undefined) continue;
    const type = asString(obj['type']);
    if (type === 'text' || type === 'input_text' || type === 'output_text' || type === 'summary_text') {
      const text = asString(obj['text']);
      if (text !== undefined && text.length > 0) chunks.push(text);
    }
  }
  return chunks.join('\n');
}

function countCodexImageBlocks(content: unknown): number {
  const arr = asArray(content);
  if (arr === undefined) return 0;
  let count = 0;
  for (const item of arr) {
    const obj = asObject(item);
    if (obj === undefined) continue;
    const type = asString(obj['type']);
    if (type === 'input_image' || type === 'image') {
      count += 1;
    }
  }
  return count;
}

function extractParentFromMetaPayload(payload: JsonObject): string | undefined {
  const direct =
    nonEmptyString(asString(payload['parent_thread_id'])) ??
    nonEmptyString(asString(payload['parentThreadId'])) ??
    nonEmptyString(asString(payload['parent_session_id'])) ??
    nonEmptyString(asString(payload['parentSession']));
  if (direct !== undefined) return direct;

  const sourceObj = asObject(payload['source']);
  if (sourceObj !== undefined) {
    const subagentObj = asObject(sourceObj['subagent']);
    const threadSpawn = asObject(subagentObj?.['thread_spawn']);
    return (
      nonEmptyString(asString(threadSpawn?.['parent_thread_id'])) ??
      nonEmptyString(asString(subagentObj?.['parent_thread_id'])) ??
      nonEmptyString(asString(sourceObj['parent_thread_id']))
    );
  }
  return undefined;
}

const SHELL_WRAPPER_BIN_PATTERN = /(?:^|\/)(?:ba|z|da|k|fi)?sh$/iu;
const SHELL_EXEC_FLAG_PATTERN = /^-(?:lc|c|cl)$/iu;

function unwrapShellCommandValue(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  const arr = asArray(value);
  if (arr === undefined) return undefined;
  const parts = arr.filter((item): item is string => typeof item === 'string' && item.length > 0);
  if (parts.length === 0) return undefined;
  const bin = parts[0] ?? '';
  const flag = parts[1] ?? '';
  if (parts.length >= 3 && SHELL_WRAPPER_BIN_PATTERN.test(bin) && SHELL_EXEC_FLAG_PATTERN.test(flag)) {
    const inner = parts.slice(2).join(' ').trim();
    return inner.length > 0 ? inner : undefined;
  }
  const joined = parts.join(' ').trim();
  return joined.length > 0 ? joined : undefined;
}

function mapPlanStatus(raw: string | undefined): PlanStepStatus {
  const normalized = raw?.trim().toLowerCase();
  if (normalized === 'completed' || normalized === 'done') return 'done';
  if (normalized === 'in_progress' || normalized === 'running') return 'in_progress';
  if (normalized === 'skipped') return 'skipped';
  if (normalized === 'failed' || normalized === 'error') return 'failed';
  return 'pending';
}

function parsePlanSteps(args: JsonObject): PlanStepItem[] {
  const rawList = asArray(args['plan']) ?? asArray(args['steps']);
  if (rawList === undefined) return [];
  const steps: PlanStepItem[] = [];
  for (const item of rawList) {
    if (steps.length >= MAX_PLAN_STEPS) break;
    const obj = asObject(item);
    if (obj === undefined) continue;
    const rawTitle =
      nonEmptyString(asString(obj['step'])) ??
      nonEmptyString(asString(obj['title'])) ??
      nonEmptyString(asString(obj['content']));
    if (rawTitle === undefined) continue;
    steps.push({
      title: summarize(rawTitle, PLAN_STEP_TITLE_LIMIT),
      status: mapPlanStatus(asString(obj['status'])),
    });
  }
  return steps;
}

interface PatchStats {
  readonly targetPath?: string;
  readonly addedLines: number;
  readonly removedLines: number;
  readonly changedSymbols: readonly string[];
}

function analyzeApplyPatch(patchText: string): PatchStats {
  const targetMatch = /^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s+(.+?)\s*$/mu.exec(patchText);
  const targetPath = nonEmptyString(targetMatch?.[1]);

  let addedLines = 0;
  let removedLines = 0;
  const addedCode: string[] = [];
  for (const line of patchText.replace(/\r\n?/gu, '\n').split('\n')) {
    if (
      line.startsWith('***') ||
      line.startsWith('+++') ||
      line.startsWith('---') ||
      line.startsWith('@@')
    ) {
      continue;
    }
    if (line.startsWith('+')) {
      addedLines += 1;
      addedCode.push(line.slice(1));
    } else if (line.startsWith('-')) {
      removedLines += 1;
    }
  }

  const changedSymbols = extractSymbolsFromCode(addedCode.join('\n'));
  return {
    ...(targetPath === undefined ? {} : { targetPath }),
    addedLines,
    removedLines,
    changedSymbols,
  };
}

function pickTargetPath(args: JsonObject | undefined): string | undefined {
  if (args === undefined) return undefined;
  for (const key of ['path', 'file_path', 'filePath', 'file', 'filename', 'target_file', 'notebook_path']) {
    const val = nonEmptyString(asString(args[key]));
    if (val !== undefined) return val;
  }
  return undefined;
}

function pickReadRange(args: JsonObject | undefined): string | undefined {
  if (args === undefined) return undefined;
  const offset = asNumber(args['offset'] ?? args['start_line'] ?? args['line_start']);
  const limit = asNumber(args['limit'] ?? args['max_lines'] ?? args['count']);
  if (offset !== undefined && limit !== undefined) {
    return `L${offset}-${offset + Math.max(limit - 1, 0)}`;
  }
  if (offset !== undefined) return `L${offset}+`;
  if (limit !== undefined) return `L1-${limit}`;
  return undefined;
}

function parseCodexToolOutput(rawOutput: unknown): {
  readonly text: string;
  readonly isError: boolean;
  readonly exitCode?: number;
  readonly durationMs?: number;
} {
  let text = '';
  let exitCode: number | undefined;
  let durationMs: number | undefined;
  let isError = false;

  const inspectObj = (obj: JsonObject): void => {
    if (typeof obj['output'] === 'string') {
      text = obj['output'];
    } else {
      const extracted = extractContentText(obj['content']);
      text = extracted.length > 0 ? extracted : JSON.stringify(obj);
    }
    const meta = asObject(obj['metadata']);
    const metaExit = asNumber(meta?.['exit_code']);
    const topExit = asNumber(obj['exit_code']);
    if (metaExit !== undefined) exitCode = metaExit;
    else if (topExit !== undefined) exitCode = topExit;

    const metaDurationSec = asNumber(meta?.['duration_seconds']);
    if (metaDurationSec !== undefined && metaDurationSec >= 0) {
      durationMs = Math.round(metaDurationSec * 1000);
    }
    if (obj['is_error'] === true) isError = true;
  };

  if (typeof rawOutput === 'string') {
    const obj = tryParseJsonObject(rawOutput);
    if (obj !== undefined) {
      inspectObj(obj);
    } else {
      text = rawOutput;
    }
  } else {
    const obj = asObject(rawOutput);
    if (obj !== undefined) {
      inspectObj(obj);
    }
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

  return {
    text,
    isError,
    ...(exitCode === undefined ? {} : { exitCode }),
    ...(durationMs === undefined ? {} : { durationMs }),
  };
}

export class CodexRolloutParser {
  private readonly classifyAction: (tool: string, args?: Record<string, unknown>) => ActionCategory;
  private readonly normalizeFingerprint: (text: string) => string;
  private readonly sourcePath: string;
  private readonly explicitParentSessionId: string | undefined;
  private readonly resolveParentSessionId: ((sessionId: string) => string | undefined) | undefined;

  private sessionId: string;
  private cwd = '';
  private parentSession: string | undefined;
  private currentModel: string | undefined;
  private metaEmitted = false;

  private previousFactId: string | null = null;
  private lastTs = 0;
  private lineCounter = 0;
  private callSeq = 0;
  private static readonly MAX_SEEN_FACT_IDS = 4096;
  private readonly seenFactIds = new Set<string>();
  private readonly pendingCalls = new Map<string, PendingCall>();
  private readonly silentToolCallIds = new Set<string>();

  // Per-turn state & deduplication counters
  private seenEventUserMsgs = 0;
  private seenEventAgentMsgs = 0;
  private emittedFallbackAssistantNote = false;
  private readonly emittedAgentMessages = new Set<string>();
  private hasThinkingInTurn = false;
  private thinkingLengthInTurn = 0;
  private turnToolCallCount = 0;
  private pendingTokenUsage: PendingTokenUsage | undefined;

  constructor(config?: CodexRolloutParserConfig) {
    this.classifyAction = config?.classifyAction ?? domainClassifyAction;
    this.normalizeFingerprint = config?.normalizeErrorFingerprint ?? domainNormalizeErrorFingerprint;
    this.sourcePath = config?.sourcePath ?? '<memory>';
    this.explicitParentSessionId = nonEmptyString(config?.parentSessionId);
    this.resolveParentSessionId = config?.resolveParentSessionId;
    this.sessionId = sessionIdFromCodexPath(this.sourcePath);
    this.parentSession =
      this.explicitParentSessionId ?? this.resolveParentSessionId?.(this.sessionId);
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

  buildSyntheticSessionMeta(tsOverride?: number): SessionMetaFact {
    this.metaEmitted = true;
    const ts = tsOverride ?? this.lastTs;
    const meta: SessionMetaFact = {
      kind: 'session_meta',
      id: this.uniqueId(`${this.sessionId}:meta`),
      parentId: null,
      ts,
      sessionId: this.sessionId,
      cwd: this.cwd,
      agentType: CODEX_AGENT_TYPE,
      ...(this.parentSession !== undefined ? { parentSession: this.parentSession } : {}),
    };
    return meta;
  }

  feed(content: string): CodexFeedResult {
    const events: FactEvent[] = [];
    const warnings: string[] = [];

    const pushFact = (fact: FactEvent): void => {
      events.push(fact);
      this.previousFactId = fact.id;
      this.lastTs = Math.max(this.lastTs, fact.ts);
    };

    const ensureMetaBeforeFact = (ts: number): void => {
      if (this.metaEmitted) return;
      const meta = this.buildSyntheticSessionMeta(ts);
      pushFact(meta);
    };

    const attachTokensToLatestNote = (usage: PendingTokenUsage): boolean => {
      for (let i = events.length - 1; i >= 0; i -= 1) {
        const candidate = events[i];
        if (candidate?.kind !== 'assistant_note') continue;
        if (candidate.outputTokens !== undefined || candidate.totalTokens !== undefined) {
          return false;
        }
        const updated: AssistantNoteFact = {
          ...candidate,
          ...(usage.reasoningTokens !== undefined && usage.reasoningTokens > 0
            ? { hasThinking: true }
            : {}),
          ...(usage.outputTokens !== undefined ? { outputTokens: usage.outputTokens } : {}),
          ...(usage.totalTokens !== undefined ? { totalTokens: usage.totalTokens } : {}),
          ...(usage.uncachedInputTokens !== undefined
            ? { uncachedInputTokens: usage.uncachedInputTokens }
            : {}),
          ...(usage.cacheReadTokens !== undefined
            ? { cacheReadTokens: usage.cacheReadTokens }
            : {}),
          ...(usage.modelContextWindow !== undefined
            ? { modelContextWindow: usage.modelContextWindow }
            : {}),
        };
        events[i] = updated;
        return true;
      }
      return false;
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

      const obj = asObject(parsed);
      if (obj === undefined) {
        warnings.push(`第 ${lineNo} 行不是 JSON 对象，已跳过（${this.sourcePath}）`);
        continue;
      }

      const ts = toEpochMs(obj['timestamp'], this.lastTs);
      this.lastTs = Math.max(this.lastTs, ts);

      const type = asString(obj['type']);
      if (type === undefined) {
        warnings.push(`第 ${lineNo} 行缺少 type 字段，已跳过（${this.sourcePath}）`);
        continue;
      }

      const payload = asObject(obj['payload']) ?? {};

      if (type === 'session_meta') {
        const sid =
          nonEmptyString(asString(payload['id'])) ??
          nonEmptyString(asString(payload['session_id']));
        if (sid !== undefined) this.sessionId = sid;

        const cwd = nonEmptyString(asString(payload['cwd']));
        if (cwd !== undefined) this.cwd = cwd;

        const model = nonEmptyString(asString(payload['model']));
        if (model !== undefined) this.currentModel = model;

        const extractedParent = extractParentFromMetaPayload(payload);
        this.parentSession =
          this.explicitParentSessionId ??
          extractedParent ??
          this.resolveParentSessionId?.(this.sessionId);

        if (!this.metaEmitted) {
          const metaTs = toEpochMs(payload['timestamp'], ts);
          pushFact(this.buildSyntheticSessionMeta(metaTs));
        }
        continue;
      }

      if (type === 'turn_context') {
        const model = nonEmptyString(asString(payload['model']));
        if (model !== undefined) this.currentModel = model;
        if (this.cwd.length === 0) {
          const cwd = nonEmptyString(asString(payload['cwd']));
          if (cwd !== undefined) this.cwd = cwd;
        }
        continue;
      }

      if (type === 'compacted') {
        ensureMetaBeforeFact(ts);
        const summaryText =
          nonEmptyString(asString(payload['message'])) ??
          nonEmptyString(asString(payload['summary']));
        const tokensBefore = asNumber(payload['tokens_before'] ?? payload['tokensBefore']);
        const compaction: CompactionFact = {
          kind: 'compaction',
          id: this.uniqueId(`${this.sessionId}:l${lineNo}:compaction`),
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

      if (type === 'event_msg') {
        const pType = asString(payload['type']);
        if (pType === 'task_started') {
          ensureMetaBeforeFact(ts);
          const lifecycle: LifecycleFact = {
            kind: 'lifecycle',
            id: this.uniqueId(`${this.sessionId}:l${lineNo}:thinking`),
            parentId: this.previousFactId,
            ts,
            state: 'thinking',
          };
          pushFact(lifecycle);
          continue;
        }

        if (pType === 'user_message') {
          const rawMsg =
            asString(payload['message']) ?? extractContentText(payload['content']);
          const cleaned = cleanCodexUserText(rawMsg);
          const contentImages = countCodexImageBlocks(payload['content']);
          const arrayImages =
            (asArray(payload['images'])?.length ?? 0) +
            (asArray(payload['local_images'])?.length ?? 0);
          const imageCount = contentImages > 0 ? contentImages : arrayImages;
          if (cleaned.length === 0 && imageCount === 0) continue;

          ensureMetaBeforeFact(ts);
          this.seenEventUserMsgs += 1;
          this.resetTurnCounters();

          const prompt: UserPromptFact = {
            kind: 'user_prompt',
            id: this.uniqueId(`${this.sessionId}:l${lineNo}:prompt`),
            parentId: this.previousFactId,
            ts,
            text: cleaned.length > 0 ? cleaned : '[图片]',
            ...(imageCount > 0 ? { imageCount } : {}),
          };
          pushFact(prompt);
          continue;
        }

        if (pType === 'agent_message') {
          ensureMetaBeforeFact(ts);
          const text =
            asString(payload['message']) ?? extractContentText(payload['content']);
          this.seenEventAgentMsgs += 1;
          if (text.trim().length > 0) {
            this.emittedAgentMessages.add(text.trim());
          }

          const note = this.buildAssistantNote(
            `${this.sessionId}:l${lineNo}:note`,
            ts,
            text,
            undefined,
            undefined,
          );
          pushFact(note);
          continue;
        }

        if (pType === 'token_count') {
          const info = asObject(payload['info']);
          const lastUsage = asObject(info?.['last_token_usage']);
          const rawWindow = asNumber(info?.['model_context_window']);
          const modelContextWindow =
            rawWindow !== undefined && Number.isInteger(rawWindow) && rawWindow > 0
              ? rawWindow
              : undefined;
          if (lastUsage !== undefined) {
            const outputTokens = asNumber(lastUsage['output_tokens']);
            const reasoningTokens = asNumber(lastUsage['reasoning_output_tokens']);
            const inputTokens = asNumber(lastUsage['input_tokens']);
            const cachedInputTokens = asNumber(lastUsage['cached_input_tokens']);
            let totalTokens = asNumber(lastUsage['total_tokens']);
            if (totalTokens === undefined) {
              if (inputTokens !== undefined || outputTokens !== undefined) {
                totalTokens = (inputTokens ?? 0) + (outputTokens ?? 0);
              }
            }
            let cacheReadTokens: number | undefined;
            let uncachedInputTokens: number | undefined;
            if (inputTokens !== undefined) {
              const nonNegInput = Math.max(0, Math.round(inputTokens));
              const rawCached =
                cachedInputTokens !== undefined ? Math.max(0, Math.round(cachedInputTokens)) : 0;
              cacheReadTokens = Math.min(rawCached, nonNegInput);
              uncachedInputTokens = Math.max(0, nonNegInput - cacheReadTokens);
            } else if (cachedInputTokens !== undefined) {
              cacheReadTokens = Math.max(0, Math.round(cachedInputTokens));
              uncachedInputTokens = 0;
            }
            const usage: PendingTokenUsage = {
              ...(outputTokens !== undefined ? { outputTokens } : {}),
              ...(totalTokens !== undefined ? { totalTokens } : {}),
              ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
              ...(uncachedInputTokens !== undefined ? { uncachedInputTokens } : {}),
              ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
              ...(modelContextWindow !== undefined ? { modelContextWindow } : {}),
            };
            if (!attachTokensToLatestNote(usage)) {
              this.pendingTokenUsage = usage;
            }
          }
          continue;
        }

        if (pType === 'task_complete') {
          ensureMetaBeforeFact(ts);
          const lastMsg = nonEmptyString(asString(payload['last_agent_message']));
          if (
            lastMsg !== undefined &&
            this.seenEventAgentMsgs === 0 &&
            !this.emittedFallbackAssistantNote &&
            !this.emittedAgentMessages.has(lastMsg)
          ) {
            this.emittedAgentMessages.add(lastMsg);
            pushFact(
              this.buildAssistantNote(
                `${this.sessionId}:l${lineNo}:complete-note`,
                ts,
                lastMsg,
                'stop',
                undefined,
              ),
            );
          }
          const idle: LifecycleFact = {
            kind: 'lifecycle',
            id: this.uniqueId(`${this.sessionId}:l${lineNo}:idle`),
            parentId: this.previousFactId,
            ts,
            state: 'idle',
          };
          pushFact(idle);
          continue;
        }

        if (pType === 'plan_update') {
          const steps = parsePlanSteps(payload);
          if (steps.length > 0) {
            ensureMetaBeforeFact(ts);
            const planFact: PlanUpdatedFact = {
              kind: 'plan_updated',
              id: this.uniqueId(`${this.sessionId}:l${lineNo}:plan`),
              parentId: this.previousFactId,
              ts,
              steps,
              sourceTool: 'plan_update',
            };
            pushFact(planFact);
          }
          continue;
        }

        if (pType === 'turn_aborted' || pType === 'turn_failed' || pType === 'error') {
          ensureMetaBeforeFact(ts);
          const errObj = asObject(payload['error']);
          const rawErr =
            nonEmptyString(asString(payload['message'])) ??
            nonEmptyString(asString(payload['reason'])) ??
            nonEmptyString(asString(payload['error'])) ??
            nonEmptyString(asString(errObj?.['message']));
          const errorMessage =
            rawErr !== undefined ? summarize(rawErr, ERROR_SUMMARY_LIMIT) : undefined;
          const stopReason = pType === 'turn_aborted' ? 'aborted' : 'error';

          pushFact(
            this.buildAssistantNote(
              `${this.sessionId}:l${lineNo}:abort-note`,
              ts,
              '',
              stopReason,
              errorMessage,
            ),
          );
          const aborted: LifecycleFact = {
            kind: 'lifecycle',
            id: this.uniqueId(`${this.sessionId}:l${lineNo}:aborted`),
            parentId: this.previousFactId,
            ts,
            state: 'aborted',
            ...(errorMessage !== undefined ? { detail: summarize(errorMessage, 120) } : {}),
          };
          pushFact(aborted);
          continue;
        }

        continue;
      }

      if (type === 'response_item') {
        const pType = asString(payload['type']);

        if (pType === 'reasoning') {
          this.hasThinkingInTurn = true;
          const summaryArr = asArray(payload['summary']);
          if (summaryArr !== undefined) {
            for (const item of summaryArr) {
              const sObj = asObject(item);
              const t = asString(sObj?.['text']) ?? asString(item);
              if (t !== undefined) this.thinkingLengthInTurn += t.trim().length;
            }
          }
          const directText =
            asString(payload['text']) ?? extractContentText(payload['content']);
          if (directText.length > 0) {
            this.thinkingLengthInTurn += directText.trim().length;
          }
          continue;
        }

        if (pType === 'message') {
          const role = asString(payload['role']) ?? '';
          if (role === 'developer' || role === 'system') continue;

          const text = extractContentText(payload['content']);
          if (role === 'user') {
            const imageCount = countCodexImageBlocks(payload['content']);
            if (this.seenEventUserMsgs > 0) {
              if (imageCount > 0) {
                for (let i = events.length - 1; i >= 0; i -= 1) {
                  const candidate = events[i];
                  if (candidate?.kind === 'user_prompt') {
                    if (candidate.imageCount === undefined) {
                      events[i] = { ...candidate, imageCount };
                    }
                    break;
                  }
                  if (
                    candidate?.kind === 'assistant_note' ||
                    candidate?.kind === 'action_started'
                  ) {
                    break;
                  }
                }
              }
              continue;
            }
            const cleaned = cleanCodexUserText(text);
            if (cleaned.length === 0 && imageCount === 0) continue;
            ensureMetaBeforeFact(ts);
            this.resetTurnCounters();
            const prompt: UserPromptFact = {
              kind: 'user_prompt',
              id: this.uniqueId(`${this.sessionId}:l${lineNo}:prompt`),
              parentId: this.previousFactId,
              ts,
              text: cleaned.length > 0 ? cleaned : '[图片]',
              ...(imageCount > 0 ? { imageCount } : {}),
            };
            pushFact(prompt);
            continue;
          }

          if (role === 'assistant') {
            if (this.seenEventAgentMsgs > 0) continue;
            const cleaned = text.trim();
            if (cleaned.length === 0) continue;
            ensureMetaBeforeFact(ts);
            this.emittedFallbackAssistantNote = true;
            this.emittedAgentMessages.add(cleaned);
            pushFact(
              this.buildAssistantNote(
                `${this.sessionId}:l${lineNo}:note`,
                ts,
                text,
                undefined,
                undefined,
              ),
            );
            continue;
          }
          continue;
        }

        if (
          pType === 'function_call' ||
          pType === 'custom_tool_call' ||
          pType === 'local_shell_call' ||
          pType === 'web_search_call'
        ) {
          ensureMetaBeforeFact(ts);
          const callId =
            nonEmptyString(asString(payload['call_id'])) ??
            nonEmptyString(asString(payload['id'])) ??
            `call_${this.callSeq}`;
          this.callSeq += 1;

          const tool =
            nonEmptyString(asString(payload['name'])) ??
            (pType === 'local_shell_call'
              ? 'local_shell'
              : pType === 'web_search_call'
                ? 'web_search'
                : 'unknown');

          const rawArgsField =
            payload['arguments'] ?? payload['input'] ?? payload['action'];
          const parsedArgs = tryParseJsonObject(rawArgsField);
          const args: JsonObject = parsedArgs ?? (typeof rawArgsField === 'string' ? { input: rawArgsField } : {});

          // Backfill cwd from tool workdir if session_meta lacked cwd.
          if (this.cwd.length === 0) {
            const workdir = nonEmptyString(asString(args['workdir']));
            if (workdir !== undefined && workdir.startsWith('/')) {
              this.cwd = workdir;
            }
          }

          const lowerTool = tool.trim().toLowerCase();

          // `update_plan` → PlanUpdatedFact (suppress noisy ActionStarted/ActionFinished pair).
          if (lowerTool === 'update_plan') {
            this.silentToolCallIds.add(callId);
            const steps = parsePlanSteps(args);
            if (steps.length > 0) {
              const planFact: PlanUpdatedFact = {
                kind: 'plan_updated',
                id: this.uniqueId(`${this.sessionId}:l${lineNo}:plan`),
                parentId: this.previousFactId,
                ts,
                steps,
                sourceTool: 'update_plan',
              };
              pushFact(planFact);
            }
            continue;
          }

          this.turnToolCallCount += 1;
          this.pendingCalls.set(callId, { tool, startedAt: ts });

          // Unwrap shell command arrays like ['bash', '-lc', innerCmd].
          const unwrappedCommand =
            unwrapShellCommandValue(args['command']) ??
            unwrapShellCommandValue(args['cmd']);
          const effectiveArgs: JsonObject =
            unwrappedCommand !== undefined ? { ...args, command: unwrappedCommand } : args;

          const category = this.classifyAction(tool, effectiveArgs);

          let targetPath = pickTargetPath(args);
          let addedLines: number | undefined;
          let removedLines: number | undefined;
          let changedSymbols: readonly string[] | undefined;

          if (lowerTool === 'apply_patch') {
            const patchText =
              typeof rawArgsField === 'string' && parsedArgs === undefined
                ? rawArgsField
                : asString(args['input']) ?? asString(args['patch']) ?? asString(args['diff']);
            if (patchText !== undefined && patchText.length > 0) {
              const stats = analyzeApplyPatch(patchText);
              targetPath = stats.targetPath ?? targetPath;
              addedLines = stats.addedLines;
              removedLines = stats.removedLines;
              if (stats.changedSymbols.length > 0) {
                changedSymbols = stats.changedSymbols;
              }
            }
          } else if (lowerTool === 'write_file' || lowerTool === 'write') {
            const content = asString(args['content']) ?? asString(args['file_text']);
            if (content !== undefined) {
              const stats = analyzeCodeEdit(undefined, content);
              addedLines = stats.addedLines;
              removedLines = stats.removedLines;
              if (stats.changedSymbols.length > 0) changedSymbols = stats.changedSymbols;
            }
          } else if (lowerTool === 'edit_file' || lowerTool === 'edit') {
            const oldText = asString(args['old_string']) ?? asString(args['oldText']);
            const newText = asString(args['new_string']) ?? asString(args['newText']);
            if (oldText !== undefined || newText !== undefined) {
              const stats = analyzeCodeEdit(oldText, newText);
              addedLines = stats.addedLines;
              removedLines = stats.removedLines;
              if (stats.changedSymbols.length > 0) changedSymbols = stats.changedSymbols;
            }
          }

          const readRange = pickReadRange(args);
          const subagentName =
            lowerTool === 'spawn_agent'
              ? nonEmptyString(asString(args['role'])) ??
                nonEmptyString(asString(args['agent_type'])) ??
                nonEmptyString(asString(args['name'])) ??
                'codex-subagent'
              : undefined;
          const rawSubagentTask =
            lowerTool === 'spawn_agent'
              ? nonEmptyString(asString(args['prompt'])) ??
                nonEmptyString(asString(args['message'])) ??
                nonEmptyString(asString(args['task']))
              : undefined;
          const subagentTask =
            rawSubagentTask !== undefined
              ? summarize(firstLineOf(rawSubagentTask), SUBAGENT_TASK_LIMIT)
              : undefined;
          const requiresApprovalHint =
            args['sandbox_permissions'] === 'require_escalated';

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
            ...(unwrappedCommand !== undefined ? { command: unwrappedCommand } : {}),
            ...(addedLines !== undefined ? { addedLines } : {}),
            ...(removedLines !== undefined ? { removedLines } : {}),
            ...(changedSymbols !== undefined ? { changedSymbols } : {}),
            ...(subagentName !== undefined ? { subagentName } : {}),
            ...(subagentTask !== undefined ? { subagentTask } : {}),
            ...(requiresApprovalHint ? { requiresApprovalHint: true } : {}),
          };
          pushFact(started);
          continue;
        }

        if (pType === 'function_call_output' || pType === 'custom_tool_call_output') {
          const callId = nonEmptyString(asString(payload['call_id'])) ?? '';
          if (callId.length > 0 && this.silentToolCallIds.has(callId)) {
            this.silentToolCallIds.delete(callId);
            continue;
          }

          ensureMetaBeforeFact(ts);
          const pending = callId.length > 0 ? this.pendingCalls.get(callId) : undefined;
          if (pending !== undefined) this.pendingCalls.delete(callId);
          const tool = pending?.tool ?? 'unknown';

          const parsedOut = parseCodexToolOutput(payload['output']);
          const durationMs =
            parsedOut.durationMs ??
            (pending !== undefined ? Math.max(0, ts - pending.startedAt) : undefined);
          const errorSummary = parsedOut.isError
            ? summarize(
                parsedOut.text.length > 0 ? parsedOut.text : `Tool ${tool} failed`,
                ERROR_SUMMARY_LIMIT,
              )
            : undefined;
          const errorFingerprint =
            parsedOut.isError && errorSummary !== undefined
              ? this.normalizeFingerprint(errorSummary)
              : undefined;
          const outputSummary = extractVerificationSummary(parsedOut.text, parsedOut.isError);

          const finished: ActionFinishedFact = {
            kind: 'action_finished',
            id: this.uniqueId(`${this.sessionId}:l${lineNo}:result`),
            parentId: this.previousFactId,
            ts,
            callId,
            tool,
            isError: parsedOut.isError,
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
      }
    }

    return { events, warnings };
  }

  private resetTurnCounters(): void {
    this.seenEventAgentMsgs = 0;
    this.emittedFallbackAssistantNote = false;
    this.hasThinkingInTurn = false;
    this.thinkingLengthInTurn = 0;
    this.turnToolCallCount = 0;
    this.pendingTokenUsage = undefined;
  }

  private buildAssistantNote(
    baseId: string,
    ts: number,
    rawText: string,
    stopReason: string | undefined,
    errorMessage: string | undefined,
  ): AssistantNoteFact {
    const usage = this.pendingTokenUsage;
    this.pendingTokenUsage = undefined;
    const hasThinking =
      this.hasThinkingInTurn ||
      (usage?.reasoningTokens !== undefined && usage.reasoningTokens > 0);
    const toolCallCount = this.turnToolCallCount;

    return {
      kind: 'assistant_note',
      id: this.uniqueId(baseId),
      parentId: this.previousFactId,
      ts,
      text: rawText.length > 0 ? summarize(rawText, NOTE_TEXT_LIMIT) : '',
      hasThinking,
      ...(stopReason !== undefined ? { stopReason } : {}),
      ...(this.currentModel !== undefined ? { model: this.currentModel } : {}),
      provider: 'openai',
      ...(errorMessage !== undefined ? { errorMessage } : {}),
      ...(this.thinkingLengthInTurn > 0 ? { thinkingLength: this.thinkingLengthInTurn } : {}),
      ...(toolCallCount > 0 ? { toolCallCount } : {}),
      ...(usage?.outputTokens !== undefined ? { outputTokens: usage.outputTokens } : {}),
      ...(usage?.totalTokens !== undefined ? { totalTokens: usage.totalTokens } : {}),
      ...(usage?.uncachedInputTokens !== undefined
        ? { uncachedInputTokens: usage.uncachedInputTokens }
        : {}),
      ...(usage?.cacheReadTokens !== undefined
        ? { cacheReadTokens: usage.cacheReadTokens }
        : {}),
      ...(usage?.modelContextWindow !== undefined
        ? { modelContextWindow: usage.modelContextWindow }
        : {}),
    };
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
    if (this.seenFactIds.size >= CodexRolloutParser.MAX_SEEN_FACT_IDS) {
      const oldest = this.seenFactIds.values().next().value;
      if (oldest !== undefined) {
        this.seenFactIds.delete(oldest);
      }
    }
    this.seenFactIds.add(id);
  }
}

export function parseCodexRolloutJsonl(
  content: string,
  sourcePath: string,
  options?: CodexParserOptions,
): IngestedSessionData {
  const parser = new CodexRolloutParser({
    ...options,
    sourcePath,
  });
  const { events, warnings } = parser.feed(content);

  let finalEvents = events;
  let finalWarnings = warnings;
  if (!parser.isMetaEmitted) {
    const meta = parser.buildSyntheticSessionMeta(parser.lastTimestamp);
    const first = events[0];
    if (first !== undefined && first.parentId === null) {
      finalEvents = [meta, { ...first, parentId: meta.id } as FactEvent, ...events.slice(1)];
    } else {
      finalEvents = [meta, ...events];
    }
    finalWarnings = [
      ...warnings,
      `未找到 session_meta 行，已按文件名推断 sessionId=${parser.knownSessionId}（${sourcePath}）`,
    ];
  }

  return {
    sessionId: parser.knownSessionId,
    cwd: parser.knownCwd,
    agentType: CODEX_AGENT_TYPE,
    events: finalEvents,
    warnings: finalWarnings,
  };
}
