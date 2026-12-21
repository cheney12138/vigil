import {
  classifyAction as domainClassifyAction,
  normalizeErrorFingerprint as domainNormalizeErrorFingerprint,
} from '../../domain/action-classifier.js';
import type {
  ActionCategory,
  ActionFinishedFact,
  ActionStartedFact,
  AssistantNoteFact,
  CompactionFact,
  FactEvent,
  LifecycleFact,
  SessionMetaFact,
  UserPromptFact,
} from '../../domain/types.js';
import type { NormalizedAgentAttributeValue, NormalizedAgentEvent } from '../../ports/live.js';

export interface OtelFactMapperOptions {
  readonly classifyAction?: (tool: string, args?: Record<string, unknown>) => ActionCategory;
  readonly normalizeErrorFingerprint?: (text: string) => string;
  readonly maxSessions?: number;
}

export interface OtelMappedBatch {
  readonly sessionId: string;
  readonly agentType: string;
  readonly cwd: string;
  readonly events: readonly FactEvent[];
}

interface SessionMapperState {
  metaEmitted: boolean;
  previousFactId: string | null;
  cwd: string;
  agentType: string;
  parentSession?: string;
  openCallIds: Set<string>;
  seenEventKeys: Set<string>;
  seenEventOrder: string[];
  seq: number;
}

const DEFAULT_MAX_SESSIONS = 128;
const MAX_SEEN_KEYS_PER_SESSION = 512;
const ERROR_SUMMARY_LIMIT = 240;

function readStringAttr(
  attrs: Readonly<Record<string, NormalizedAgentAttributeValue>>,
  ...keys: readonly string[]
): string | undefined {
  for (const key of keys) {
    const value = attrs[key];
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed.length > 0) {
        return trimmed;
      }
    }
  }
  return undefined;
}

function readNumberAttr(
  attrs: Readonly<Record<string, NormalizedAgentAttributeValue>>,
  ...keys: readonly string[]
): number | undefined {
  for (const key of keys) {
    const value = attrs[key];
    if (typeof value === 'number' && Number.isFinite(value)) {
      return value;
    }
    if (typeof value === 'string') {
      const parsed = Number(value.trim());
      if (Number.isFinite(parsed)) {
        return parsed;
      }
    }
  }
  return undefined;
}

function readBooleanAttr(
  attrs: Readonly<Record<string, NormalizedAgentAttributeValue>>,
  ...keys: readonly string[]
): boolean | undefined {
  for (const key of keys) {
    const value = attrs[key];
    if (typeof value === 'boolean') {
      return value;
    }
    if (typeof value === 'string') {
      const lower = value.trim().toLowerCase();
      if (lower === 'true' || lower === '1') return true;
      if (lower === 'false' || lower === '0') return false;
    }
  }
  return undefined;
}

function parseToolArgs(
  attrs: Readonly<Record<string, NormalizedAgentAttributeValue>>,
): Record<string, unknown> | undefined {
  const result: Record<string, unknown> = {};
  const rawArgs = attrs['gen_ai.tool.arguments'] ?? attrs['tool_parameters'] ?? attrs['function_args'];
  if (typeof rawArgs === 'string') {
    const trimmed = rawArgs.trim();
    if (trimmed.startsWith('{')) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
          Object.assign(result, parsed as Record<string, unknown>);
        }
      } catch {
        // Ignore unparseable JSON tool arguments.
      }
    }
  }

  for (const key of ['command', 'cmd', 'commandLine', 'command_line', 'target_path', 'file_path', 'path', 'file']) {
    const val = attrs[key];
    if (val !== undefined && result[key] === undefined) {
      result[key] = val;
    }
  }

  return Object.keys(result).length > 0 ? result : undefined;
}

function extractCommand(args?: Record<string, unknown>): string | undefined {
  if (args === undefined) {
    return undefined;
  }
  for (const key of ['command', 'cmd', 'commandLine', 'command_line', 'shellCommand']) {
    const val = args[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  return undefined;
}

function extractTargetPath(args?: Record<string, unknown>): string | undefined {
  if (args === undefined) {
    return undefined;
  }
  for (const key of ['file_path', 'target_path', 'targetPath', 'path', 'file', 'filename']) {
    const val = args[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  return undefined;
}

function buildDedupeKey(event: NormalizedAgentEvent): string | undefined {
  const attrs = event.attributes;
  const callId = readStringAttr(attrs, 'gen_ai.tool.call.id', 'call_id');
  if (event.spanId !== undefined) {
    return `${event.eventName}|span:${event.spanId}|${event.timestampMs}`;
  }
  if (callId !== undefined) {
    return `${event.eventName}|call:${callId}|${event.timestampMs}`;
  }
  const eventId = readStringAttr(attrs, 'event.id');
  if (eventId !== undefined) {
    return `${event.eventName}|id:${eventId}`;
  }
  // For timestamped telemetry without explicit spanId/callId, dedupe exact OTLP retry duplicates.
  const toolName = readStringAttr(attrs, 'gen_ai.tool.name') ?? '';
  const model = readStringAttr(attrs, 'gen_ai.response.model', 'gen_ai.request.model') ?? '';
  const inTok = readNumberAttr(attrs, 'gen_ai.usage.input_tokens') ?? '';
  const outTok = readNumberAttr(attrs, 'gen_ai.usage.output_tokens') ?? '';
  const prompt = readStringAttr(attrs, 'gen_ai.prompt') ?? '';
  return `${event.eventName}|ts:${event.timestampMs}|${event.traceId ?? ''}|${toolName}|${model}|${inTok}:${outTok}|${prompt.slice(0, 48)}`;
}

export class OtelFactMapper {
  private readonly classifyAction: (tool: string, args?: Record<string, unknown>) => ActionCategory;
  private readonly normalizeErrorFingerprint: (text: string) => string;
  private readonly maxSessions: number;
  private readonly sessions = new Map<string, SessionMapperState>();

  constructor(options?: OtelFactMapperOptions) {
    this.classifyAction = options?.classifyAction ?? domainClassifyAction;
    this.normalizeErrorFingerprint =
      options?.normalizeErrorFingerprint ?? domainNormalizeErrorFingerprint;
    this.maxSessions =
      options?.maxSessions !== undefined && Number.isFinite(options.maxSessions) && options.maxSessions >= 1
        ? Math.floor(options.maxSessions)
        : DEFAULT_MAX_SESSIONS;
  }

  private getOrCreateSession(event: NormalizedAgentEvent): SessionMapperState {
    const existing = this.sessions.get(event.sessionId);
    const cwd = readStringAttr(event.attributes, 'vigil.cwd', 'cwd', 'workspace.path');
    const parentSession = readStringAttr(event.attributes, 'gen_ai.session.parent_id');

    if (existing !== undefined) {
      // Touch for LRU ordering.
      this.sessions.delete(event.sessionId);
      this.sessions.set(event.sessionId, existing);
      if (cwd !== undefined && existing.cwd.length === 0) {
        existing.cwd = cwd;
      }
      if (parentSession !== undefined && existing.parentSession === undefined) {
        existing.parentSession = parentSession;
      }
      return existing;
    }

    const created: SessionMapperState = {
      metaEmitted: false,
      previousFactId: null,
      cwd: cwd ?? '',
      agentType: event.agentId,
      ...(parentSession !== undefined ? { parentSession } : {}),
      openCallIds: new Set<string>(),
      seenEventKeys: new Set<string>(),
      seenEventOrder: [],
      seq: 0,
    };

    this.sessions.set(event.sessionId, created);
    while (this.sessions.size > this.maxSessions) {
      const oldestKey = this.sessions.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      this.sessions.delete(oldestKey);
    }

    return created;
  }

  private markAndCheckDuplicate(state: SessionMapperState, event: NormalizedAgentEvent): boolean {
    const key = buildDedupeKey(event);
    if (key === undefined) {
      return false;
    }
    if (state.seenEventKeys.has(key)) {
      return true;
    }
    state.seenEventKeys.add(key);
    state.seenEventOrder.push(key);
    while (state.seenEventOrder.length > MAX_SEEN_KEYS_PER_SESSION) {
      const evicted = state.seenEventOrder.shift();
      if (evicted !== undefined) {
        state.seenEventKeys.delete(evicted);
      }
    }
    return false;
  }

  private nextFactId(sessionId: string, state: SessionMapperState): string {
    state.seq += 1;
    return `otlp:${sessionId}:${state.seq}`;
  }

  mapEvents(events: readonly NormalizedAgentEvent[]): readonly OtelMappedBatch[] {
    if (events.length === 0) {
      return [];
    }

    const batchBySession = new Map<
      string,
      { sessionId: string; agentType: string; cwd: string; events: FactEvent[] }
    >();

    for (const event of events) {
      const state = this.getOrCreateSession(event);
      if (this.markAndCheckDuplicate(state, event)) {
        continue;
      }

      let bucket = batchBySession.get(event.sessionId);
      if (bucket === undefined) {
        bucket = {
          sessionId: event.sessionId,
          agentType: state.agentType,
          cwd: state.cwd,
          events: [],
        };
        batchBySession.set(event.sessionId, bucket);
      } else if (bucket.cwd.length === 0 && state.cwd.length > 0) {
        bucket.cwd = state.cwd;
      }

      const emit = (fact: FactEvent): void => {
        state.previousFactId = fact.id;
        bucket.events.push(fact);
      };

      if (!state.metaEmitted) {
        const meta: SessionMetaFact = {
          id: this.nextFactId(event.sessionId, state),
          parentId: null,
          ts: event.timestampMs,
          kind: 'session_meta',
          sessionId: event.sessionId,
          cwd: state.cwd,
          agentType: state.agentType,
          ...(state.parentSession !== undefined ? { parentSession: state.parentSession } : {}),
        };
        state.metaEmitted = true;
        emit(meta);
      }

      const attrs = event.attributes;

      switch (event.eventName) {
        case 'gen_ai.session.start': {
          // Session meta already emitted above on first event.
          break;
        }

        case 'gen_ai.user.prompt': {
          const text = readStringAttr(attrs, 'gen_ai.prompt', 'prompt', 'user_prompt') ?? '';
          const promptFact: UserPromptFact = {
            id: this.nextFactId(event.sessionId, state),
            parentId: state.previousFactId,
            ts: event.timestampMs,
            kind: 'user_prompt',
            text,
          };
          emit(promptFact);

          const thinkingFact: LifecycleFact = {
            id: this.nextFactId(event.sessionId, state),
            parentId: state.previousFactId,
            ts: event.timestampMs,
            kind: 'lifecycle',
            state: 'thinking',
          };
          emit(thinkingFact);
          break;
        }

        case 'gen_ai.tool.call': {
          const tool = readStringAttr(attrs, 'gen_ai.tool.name', 'tool_name', 'function_name') ?? 'unknown_tool';
          const callId =
            readStringAttr(attrs, 'gen_ai.tool.call.id', 'call_id') ??
            event.spanId ??
            `otlp-call-${state.seq + 1}`;
          const args = parseToolArgs(attrs);
          const category = this.classifyAction(tool, args);
          const command = extractCommand(args);
          const targetPath = extractTargetPath(args);

          const startedFact: ActionStartedFact = {
            id: this.nextFactId(event.sessionId, state),
            parentId: state.previousFactId,
            ts: event.timestampMs,
            kind: 'action_started',
            callId,
            tool,
            category,
            ...(targetPath !== undefined ? { targetPath } : {}),
            ...(command !== undefined ? { command } : {}),
          };
          state.openCallIds.add(callId);
          emit(startedFact);
          break;
        }

        case 'gen_ai.tool.result': {
          const tool = readStringAttr(attrs, 'gen_ai.tool.name', 'tool_name', 'function_name') ?? 'unknown_tool';
          const callId =
            readStringAttr(attrs, 'gen_ai.tool.call.id', 'call_id') ??
            event.spanId ??
            `otlp-call-${state.seq + 1}`;
          const durationMsRaw = readNumberAttr(attrs, 'duration_ms');
          const durationMs =
            durationMsRaw !== undefined && durationMsRaw >= 0 ? Math.round(durationMsRaw) : undefined;
          const args = parseToolArgs(attrs);

          if (!state.openCallIds.has(callId)) {
            const category = this.classifyAction(tool, args);
            const command = extractCommand(args);
            const targetPath = extractTargetPath(args);
            const syntheticStartTs = Math.max(0, event.timestampMs - (durationMs ?? 0));

            const syntheticStarted: ActionStartedFact = {
              id: this.nextFactId(event.sessionId, state),
              parentId: state.previousFactId,
              ts: syntheticStartTs,
              kind: 'action_started',
              callId,
              tool,
              category,
              ...(targetPath !== undefined ? { targetPath } : {}),
              ...(command !== undefined ? { command } : {}),
            };
            emit(syntheticStarted);
          } else {
            state.openCallIds.delete(callId);
          }

          const explicitOk = readBooleanAttr(attrs, 'gen_ai.tool.success', 'success', 'ok');
          const errorText = readStringAttr(attrs, 'error.message', 'error');
          const ok = explicitOk !== undefined ? explicitOk : errorText === undefined;
          const isError = !ok;
          const errorSummary =
            isError && errorText !== undefined ? errorText.slice(0, ERROR_SUMMARY_LIMIT) : undefined;
          const errorFingerprint =
            isError && errorText !== undefined
              ? this.normalizeErrorFingerprint(errorText) || undefined
              : undefined;

          const finishedFact: ActionFinishedFact = {
            id: this.nextFactId(event.sessionId, state),
            parentId: state.previousFactId,
            ts: event.timestampMs,
            kind: 'action_finished',
            callId,
            tool,
            isError,
            ...(durationMs !== undefined ? { durationMs } : {}),
            ...(errorSummary !== undefined ? { errorSummary } : {}),
            ...(errorFingerprint !== undefined ? { errorFingerprint } : {}),
          };
          emit(finishedFact);
          break;
        }

        case 'gen_ai.turn.finish': {
          const model = readStringAttr(attrs, 'gen_ai.response.model', 'gen_ai.request.model', 'model');
          const inputTokensRaw = readNumberAttr(attrs, 'gen_ai.usage.input_tokens', 'input_tokens');
          const cacheReadRaw = readNumberAttr(
            attrs,
            'gen_ai.usage.cache_read.input_tokens',
            'cache_read_tokens',
          );
          const cacheWriteRaw = readNumberAttr(
            attrs,
            'gen_ai.usage.cache_creation.input_tokens',
            'cache_creation_tokens',
          );
          const outputTokensRaw = readNumberAttr(attrs, 'gen_ai.usage.output_tokens', 'output_tokens');
          const totalTokensRaw = readNumberAttr(attrs, 'gen_ai.usage.total_tokens', 'total_tokens');

          const hasPromptTelemetry =
            inputTokensRaw !== undefined || cacheReadRaw !== undefined || cacheWriteRaw !== undefined;
          const uncachedInputTokens = hasPromptTelemetry
            ? Math.max(0, Math.round((inputTokensRaw ?? 0) + (cacheWriteRaw ?? 0)))
            : undefined;
          const cacheReadTokens =
            cacheReadRaw !== undefined ? Math.max(0, Math.round(cacheReadRaw)) : undefined;
          const cacheWriteTokens =
            cacheWriteRaw !== undefined ? Math.max(0, Math.round(cacheWriteRaw)) : undefined;
          const outputTokens =
            outputTokensRaw !== undefined ? Math.max(0, Math.round(outputTokensRaw)) : undefined;
          const hasAnyUsage = hasPromptTelemetry || outputTokensRaw !== undefined;
          const totalTokens =
            totalTokensRaw !== undefined
              ? Math.max(0, Math.round(totalTokensRaw))
              : hasAnyUsage
                ? Math.max(
                    0,
                    Math.round(
                      (inputTokensRaw ?? 0) +
                        (cacheReadRaw ?? 0) +
                        (cacheWriteRaw ?? 0) +
                        (outputTokensRaw ?? 0),
                    ),
                  )
                : undefined;

          const durationMsRaw = readNumberAttr(attrs, 'duration_ms', 'gen_ai.turn.duration_ms');
          const responseDurationMs =
            durationMsRaw !== undefined && durationMsRaw >= 0 ? Math.round(durationMsRaw) : undefined;
          const errorMessage = readStringAttr(attrs, 'error.message', 'error');
          const finishReasonsAttr = attrs['gen_ai.response.finish_reasons'];
          const finishReasons = Array.isArray(finishReasonsAttr)
            ? finishReasonsAttr.map((r) => String(r).toLowerCase())
            : typeof finishReasonsAttr === 'string'
              ? [finishReasonsAttr.toLowerCase()]
              : [];
          const isError = errorMessage !== undefined || finishReasons.includes('error');
          const hasExplicitContentAttr =
            attrs['gen_ai.assistant.text'] !== undefined || attrs['gen_ai.completion'] !== undefined;
          const text = readStringAttr(attrs, 'gen_ai.assistant.text', 'gen_ai.completion') ?? '';

          const noteFact: AssistantNoteFact = {
            id: this.nextFactId(event.sessionId, state),
            parentId: state.previousFactId,
            ts: event.timestampMs,
            kind: 'assistant_note',
            text,
            hasThinking: false,
            stopReason: isError ? 'error' : 'stop',
            ...(model !== undefined ? { model } : {}),
            ...(uncachedInputTokens !== undefined ? { uncachedInputTokens } : {}),
            ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
            ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
            ...(outputTokens !== undefined ? { outputTokens } : {}),
            ...(totalTokens !== undefined ? { totalTokens } : {}),
            ...(responseDurationMs !== undefined ? { responseDurationMs } : {}),
            ...(errorMessage !== undefined ? { errorMessage } : {}),
            ...(!hasExplicitContentAttr ? { contentRedacted: true } : {}),
            timestampAnchor: 'end',
          };
          emit(noteFact);

          if (state.openCallIds.size === 0) {
            const lifecycleFact: LifecycleFact = {
              id: this.nextFactId(event.sessionId, state),
              parentId: state.previousFactId,
              ts: event.timestampMs,
              kind: 'lifecycle',
              state: isError ? 'aborted' : 'idle',
            };
            emit(lifecycleFact);
          }
          break;
        }

        case 'gen_ai.compaction': {
          const tokensBefore = readNumberAttr(attrs, 'tokens_before', 'gen_ai.compaction.tokens_before');
          const tokensAfter = readNumberAttr(attrs, 'tokens_after', 'gen_ai.compaction.tokens_after');
          const durationMs = readNumberAttr(attrs, 'duration_ms');
          const compactionFact: CompactionFact = {
            id: this.nextFactId(event.sessionId, state),
            parentId: state.previousFactId,
            ts: event.timestampMs,
            kind: 'compaction',
            triggerSource: 'harness_native',
            ...(tokensBefore !== undefined ? { tokensBefore: Math.round(tokensBefore) } : {}),
            ...(tokensAfter !== undefined ? { tokensAfter: Math.round(tokensAfter) } : {}),
            ...(durationMs !== undefined ? { durationMs: Math.round(durationMs) } : {}),
          };
          emit(compactionFact);

          const lifecycleFact: LifecycleFact = {
            id: this.nextFactId(event.sessionId, state),
            parentId: state.previousFactId,
            ts: event.timestampMs,
            kind: 'lifecycle',
            state: 'compacting',
          };
          emit(lifecycleFact);
          break;
        }

        default: {
          // Unknown custom event: session_meta was ensured above.
          break;
        }
      }
    }

    const batches: OtelMappedBatch[] = [];
    for (const bucket of batchBySession.values()) {
      if (bucket.events.length > 0) {
        batches.push({
          sessionId: bucket.sessionId,
          agentType: bucket.agentType,
          cwd: bucket.cwd,
          events: bucket.events,
        });
      }
    }
    return batches;
  }
}
