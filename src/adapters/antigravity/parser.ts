// ============================================================================
// Antigravity (AGY) transcript.jsonl → canonical FactEvent[] 解析内核
//
// AGY 的 brain/<conversationId>/.system_generated/logs/transcript.jsonl 是
// append-only 的「步骤日志」，每行一个 step：
//
//   { step_index, source, type, status, created_at, content?, thinking?,
//     tool_calls?, error?, model? }
//
// 与 Pi 的树形 JSONL 不同，它没有 parentId —— 事实链由本解析器顺序串起来。
// 关键难点（全部来自真实数据）：
//
//  1) tool_calls[].args 的每个值往往被 **再次 JSON 字符串化**
//     （`Path: "\"/Users/x/a.ts\""`、`edits: "[{...}]"`、`bestEffort: "true"`），
//     所以必须 decodeAgyArgValue() 自动解包一层。
//  2) 一个 PLANNER_RESPONSE 可以带多个 tool_call，随后按顺序每调用一条 GENERIC
//     （工具结果）。因此必须维护「待配对队列」：PLANNER 入队、GENERIC 出队。
//  3) update_steps / update_focus 这类纯状态工具不发 action 事实，但仍占位
//     消耗一条 GENERIC（标记 skipped 丢弃，避免动作数被污染）。
//  4) mcp_agy-fast_fast_apply_edits 一次改多个文件，而只有一条 GENERIC：
//     多文件时按 `${callId}#${i}` 发多条 action_started，收到 GENERIC 时整批收尾，
//     这样 touchedFiles 才能完整记账。
//
// 容错优先：任何单行损坏只记 warnings，绝不抛异常。
// ============================================================================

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
  LifecycleState,
  PlanStepItem,
  PlanStepStatus,
  PlanUpdatedFact,
  SessionMetaFact,
  UserPromptFact,
} from '../../domain/types.js';

export const ANTIGRAVITY_AGENT_TYPE = 'antigravity';

const ERROR_SUMMARY_LIMIT = 240;
const NOTE_TEXT_LIMIT = 600;
const FOCUS_DETAIL_LIMIT = 160;
const PLAN_STEP_TITLE_LIMIT = 120;
const MAX_PLAN_STEPS = 12;
/** 单文件累计的触达符号上限（防多 hunk 挂载几十个名字）。 */
const MAX_CHANGED_SYMBOLS = 12;

const VALID_PLAN_STEP_STATUSES: ReadonlySet<string> = new Set<PlanStepStatus>([
  'pending',
  'in_progress',
  'done',
  'skipped',
  'failed',
]);

const TRUNCATED_AGY_VALUE_PATTERN = /<truncated\s+\d+\s+bytes>/u;

/** 纯状态工具：不发 action 事实（仍占位消耗一条 GENERIC）。 */
const STATE_TOOL_NAMES: ReadonlySet<string> = new Set<string>([
  'update_steps',
  'update_focus',
  'update_tasks',
  'update_plan',
]);

/**
 * 注意：normalizeToolName() 会把 `-` / `.` 等一律换成 `_`，所以这里的集合
 * 统一使用归一化后的名字（
 * `mcp_agy-fast_fast_apply_edits` → `mcp_agy_fast_fast_apply_edits`）。
 */

/** mcp_agy-fast_* 里属于「读」的工具（category=inspect）。 */
const AGY_INSPECT_TOOLS: ReadonlySet<string> = new Set<string>([
  'mcp_agy_fast_fast_batch_search',
  'mcp_agy_fast_fast_quick_outline',
  'mcp_agy_fast_fast_read_slices',
  'mcp_agy_fast_fast_search_context',
  'mcp_agy_fast_fast_ctx_index',
  'mcp_agy_fast_fast_acp_status',
]);

const AGY_APPLY_EDITS_TOOLS: ReadonlySet<string> = new Set<string>([
  'mcp_agy_fast_fast_apply_edits',
  'mcp_agy_fast_fast_write_file',
]);

const AGY_RUN_CHECKS_TOOLS: ReadonlySet<string> = new Set<string>([
  'mcp_agy_fast_fast_run_checks',
]);

export interface AntigravityParserOptions {
  /** 会话 id（AGY conversationId）。缺省时由调用方从目录名注入。 */
  readonly sessionId?: string;
  /** 已知工作目录（通常来自 DB 的 workspace_uris），用于解析相对路径。 */
  readonly cwd?: string;
  readonly classifyAction?: (tool: string, args?: Record<string, unknown>) => ActionCategory;
  readonly normalizeErrorFingerprint?: (text: string) => string;
}

export interface AntigravityFeedResult {
  readonly events: readonly FactEvent[];
  readonly warnings: readonly string[];
}

// ============================================================================
// 宽松 JSON 访问器
// ============================================================================

type JsonObject = Record<string, unknown>;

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

function asFiniteNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'bigint') return Number(value);
  return undefined;
}

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/gu, ' ').trim();
}

function summarize(text: string, limit: number): string {
  const collapsed = collapseWhitespace(text);
  return collapsed.length > limit ? `${collapsed.slice(0, limit)}…` : collapsed;
}

function toEpochMs(value: unknown, fallback: number): number {
  if (typeof value === 'string' && value.length > 0) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value < 1e12 ? Math.round(value * 1000) : Math.round(value);
  }
  return fallback;
}

// ============================================================================
// AGY 双重 JSON 解包
// ============================================================================

/** 检测 AGY transcript 截断标记（例如 `\n<truncated 1290 bytes>`）。 */
export function isTruncatedAgyValue(text: string | undefined): boolean {
  return text !== undefined && TRUNCATED_AGY_VALUE_PATTERN.test(text);
}

/**
 * AGY tool_call args 的每个值常常是「再次 JSON 字符串化」的产物：
 *
 *   { Path: '"/Users/x/a.ts"', CommandLine: '"hc run ..."', edits: '[{...}]' }
 *
 * 这里只解包 **一层**：`'"abc"'` → `'abc'`，`'[{...}]'` → 数组，`'true'` → true。
 * 解析失败（例如被 AGY 截断的超长 edits）原样返回，绝不抛异常。
 */
export function decodeAgyArgValue(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (trimmed.length < 2) return value;
  const first = trimmed[0];
  const looksLikeJson =
    first === '"' ||
    first === '{' ||
    first === '[' ||
    first === '-' ||
    (first !== undefined && /[0-9tfn]/i.test(first));
  if (!looksLikeJson) return value;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return value;
  }
}

/** 把整个 args 对象逐值解包一层（不递归进数组内部）。 */
export function decodeAgyArgs(rawArgs: JsonObject | undefined): JsonObject {
  if (rawArgs === undefined) return {};
  const decoded: JsonObject = {};
  for (const [key, value] of Object.entries(rawArgs)) {
    decoded[key] = decodeAgyArgValue(value);
  }
  return decoded;
}

function decodeStringLiteral(value: string): string | undefined {
  try {
    const parsed = JSON.parse(value) as unknown;
    return typeof parsed === 'string' ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function joinPath(cwd: string, target: string): string {
  if (cwd.length === 0) return target;
  const base = cwd.replace(/\/+$/u, '');
  const rel = target.replace(/^\.\//u, '').replace(/^\/+/u, '');
  return `${base}/${rel}`;
}

function absolutize(target: string, cwd: string): string {
  const trimmed = target.trim();
  if (trimmed.length === 0) return '';
  if (trimmed.startsWith('/') || /^[A-Za-z]:[/\\]/u.test(trimmed)) return trimmed;
  return joinPath(cwd, trimmed);
}

/** `~/.gemini/...` 是 AGY 自己的私有目录，不能当工作目录。 */
function isUsableCwd(candidate: string): boolean {
  return candidate.startsWith('/') && !candidate.includes('/.gemini/');
}

// ============================================================================
// USER_INPUT 清洗
// ============================================================================

const CONTEXT_SUMMARY_BLOCK = /<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/gu;
const ADDITIONAL_METADATA_BLOCK = /<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gu;
const USER_SETTINGS_BLOCK = /<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gu;
const USER_REQUEST_TAG = /<\/?USER_REQUEST>/gu;

/** 去掉 AGY 注入的元数据包装，只留下用户真实输入。 */
export function cleanAgyUserContent(content: string): string {
  return content
    .replace(CONTEXT_SUMMARY_BLOCK, '')
    .replace(ADDITIONAL_METADATA_BLOCK, '')
    .replace(USER_SETTINGS_BLOCK, '')
    .replace(USER_REQUEST_TAG, '')
    .trim();
}

interface InlineVerifyResult {
  readonly passed: boolean;
  readonly command: string;
  readonly durationMs?: number;
}

function extractInlineVerifyResult(content: string): InlineVerifyResult | undefined {
  const match = /Verify\s+\[(PASS|FAIL)[^\]]*?(?:(\d+)\s*ms)?\]\s*`([^`]+)`/u.exec(content);
  if (match === null) return undefined;
  const statusWord = match[1];
  const durationRaw = match[2];
  const command = match[3]?.trim();
  if (command === undefined || command.length === 0) return undefined;
  const durationMs = durationRaw !== undefined ? Number(durationRaw) : undefined;
  return {
    passed: statusWord === 'PASS',
    command,
    ...(durationMs !== undefined && Number.isFinite(durationMs) ? { durationMs } : {}),
  };
}

function extractBackgroundTaskId(content: string): string | undefined {
  const match = /Tool is running as a background task with task id:\s*([^\s\r\n]+)/u.exec(content);
  const id = match?.[1]?.trim();
  return id !== undefined && id.length > 0 ? id : undefined;
}

function extractFinishedBackgroundTaskId(content: string): string | undefined {
  const match =
    /Task id\s+"([^"]+)"\s+(?:finished|was\s+cancell?ed|failed|timed\s+out)/iu.exec(content);
  const id = match?.[1]?.trim();
  return id !== undefined && id.length > 0 ? id : undefined;
}

function extractTerminatedBackgroundTaskId(content: string): string | undefined {
  const match =
    /(?:cannot kill task|killed task|terminated task)\s+"([^"]+)"|Task\s+"([^"]+)"\s+(?:cancell?ed|killed|terminated|finished)/iu.exec(
      content,
    );
  const id = (match?.[1] ?? match?.[2])?.trim();
  return id !== undefined && id.length > 0 ? id : undefined;
}

function isNoisePrompt(text: string): boolean {
  if (text.length === 0) return true;
  return /^\/compact$/u.test(text.trim());
}

// ============================================================================
// 工具调用 → 一次性事实计划
// ============================================================================

interface PendingToolCall {
  /** 需要收尾的 callId（apply_edits 多文件时是多个）。 */
  readonly callIds: readonly string[];
  /** 与 `callIds` 一一对应的目标文件，用于从 GENERIC 输出里回填每文件行数。 */
  readonly targets: readonly (string | undefined)[];
  readonly tool: string;
  /** 纯状态工具：丢弃对应的 GENERIC，不发任何 action 事实。 */
  readonly skipped: boolean;
  /** 长驻守护进程（`IsDaemon: true`）：后台启动即视为完成，不阻塞 pendingTools 也不触发卡死告警。 */
  readonly isDaemon?: boolean;
  readonly startedAt: number;
}

interface PlannedCall {
  readonly callIds: readonly string[];
  readonly tool: string;
  readonly skipped: boolean;
  readonly isDaemon?: boolean;
  readonly startedFacts: readonly ActionStartedFact[];
  readonly extraFacts?: readonly FactEvent[];
}

// ============================================================================
// 解析器
// ============================================================================

function isTruthyFlag(value: unknown): boolean {
  if (value === true) return true;
  if (typeof value === 'string') {
    const normalized = value.trim().replace(/^"+|"+$/gu, '').toLowerCase();
    return normalized === 'true' || normalized === '1';
  }
  return false;
}

function isKeepaliveSystemMessage(content: string): boolean {
  return /\bReply with OK only\.?\b/iu.test(content);
}

function isKeepaliveAckText(content: string): boolean {
  return /^ok[.!！。]?$/iu.test(content.trim());
}

export class AntigravityTranscriptParser {
  private readonly options: AntigravityParserOptions;
  private readonly classify: (tool: string, args?: Record<string, unknown>) => ActionCategory;
  private readonly normalizeFingerprint: (text: string) => string;

  private readonly seenFactIds = new Set<string>();
  private readonly queue: PendingToolCall[] = [];
  /** AGY 转后台执行的命令（GENERIC status=RUNNING）：等对应 SYSTEM_MESSAGE 完成回执后再发 action_finished。 */
  private readonly backgroundTasks = new Map<string, PendingToolCall>();

  private sessionId: string;
  private cwd: string;
  private previousFactId: string | null = null;
  private lastTs = 0;
  /** update_focus 提取出的 focus 摘要，由调用方（tailer）转成 lifecycle 事实。 */
  private pendingFocus: { detail: string; ts: number } | undefined;
  /** Billion-Context 等插件触发的 KV-Cache 保活心跳（Reply with OK only. → OK），绝不唤醒已结束会话或污染进度文案。 */
  private pendingKeepalivePing = false;
  private lastKeepaliveAt = 0;

  constructor(options?: AntigravityParserOptions) {
    this.options = options ?? {};
    this.classify = options?.classifyAction ?? domainClassifyAction;
    this.normalizeFingerprint =
      options?.normalizeErrorFingerprint ?? domainNormalizeErrorFingerprint;
    this.sessionId = options?.sessionId ?? 'unknown-agy-session';
    this.cwd = options?.cwd ?? '';
  }

  get knownCwd(): string {
    return this.cwd;
  }

  get lastTimestamp(): number {
    return this.lastTs;
  }

  get previousId(): string | null {
    return this.previousFactId;
  }

  /** 尚未与 GENERIC / 后台回执配对的工具数（skipped 的不算）→ 决定 lifecycle 是否 executing_tool。 */
  get pendingToolCount(): number {
    const queued = this.queue.reduce((total, entry) => (entry.skipped ? total : total + 1), 0);
    return queued + this.backgroundTasks.size;
  }

  /** 尚未收尾的工具名（用于 lifecycle detail，例如 `hc wait` / 后台 `run_command`）。 */
  get pendingTools(): readonly string[] {
    return [
      ...this.queue.filter((entry) => !entry.skipped).map((entry) => entry.tool),
      ...[...this.backgroundTasks.values()].map((entry) => entry.tool),
    ];
  }

  /** 是否正处于或刚完成一次 KV-Cache 保活心跳（20s 窗口内且无真实用户/工具新动作）。 */
  isKeepaliveRecent(nowMs: number): boolean {
    if (this.pendingKeepalivePing) return true;
    if (this.lastKeepaliveAt <= 0) return false;
    const elapsed = nowMs - this.lastKeepaliveAt;
    return elapsed >= 0 && elapsed < 20_000;
  }

  setKnownCwd(cwd: string): void {
    if (this.cwd.length === 0 && cwd.length > 0) this.cwd = cwd;
  }

  // --------------------------------------------------------------------------
  // 合成事实（session_meta / lifecycle）
  // --------------------------------------------------------------------------

  buildSessionMeta(ts?: number, cwdOverride?: string, parentSession?: string): SessionMetaFact {
    const factTs = ts !== undefined && ts > 0 ? ts : this.lastTs > 0 ? this.lastTs : Date.now();
    const factCwd = cwdOverride !== undefined && cwdOverride.length > 0 ? cwdOverride : this.cwd;
    const trimmedParent = parentSession?.trim();
    const fact: SessionMetaFact = {
      kind: 'session_meta',
      id: this.uniqueId(`${this.sessionId}:meta`),
      parentId: null,
      ts: factTs,
      sessionId: this.sessionId,
      cwd: factCwd,
      agentType: ANTIGRAVITY_AGENT_TYPE,
      ...(trimmedParent !== undefined && trimmedParent.length > 0
        ? { parentSession: trimmedParent }
        : {}),
    };
    this.previousFactId = fact.id;
    return fact;
  }

  createLifecycleFact(state: LifecycleState, detail?: string, ts?: number): LifecycleFact {
    const factTs = ts !== undefined && ts > 0 ? ts : Date.now();
    const fact: LifecycleFact = {
      kind: 'lifecycle',
      id: this.uniqueId(`${this.sessionId}:lifecycle:${factTs}:${state}`),
      parentId: this.previousFactId,
      ts: factTs,
      state,
      ...(detail === undefined || detail.length === 0 ? {} : { detail }),
    };
    this.previousFactId = fact.id;
    this.lastTs = Math.max(this.lastTs, factTs);
    return fact;
  }

  // --------------------------------------------------------------------------
  // 输入：整段 / 单行
  // --------------------------------------------------------------------------

  feed(content: string): AntigravityFeedResult {
    const events: FactEvent[] = [];
    const warnings: string[] = [];
    for (const rawLine of content.split('\n')) {
      const line = rawLine.trim();
      if (line.length === 0) continue;
      const result = this.feedLine(line);
      events.push(...result.events);
      warnings.push(...result.warnings);
    }
    return { events, warnings };
  }

  feedLine(line: string): AntigravityFeedResult {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line) as unknown;
    } catch {
      return { events: [], warnings: [`AGY transcript 行 JSON 解析失败，已跳过（${this.sessionId}）`] };
    }
    const entry = asObject(parsed);
    if (entry === undefined) {
      return { events: [], warnings: [`AGY transcript 行不是 JSON 对象，已跳过（${this.sessionId}）`] };
    }
    return this.feedEntry(entry);
  }

  // --------------------------------------------------------------------------
  // 单条 step
  // --------------------------------------------------------------------------

  private feedEntry(entry: JsonObject): AntigravityFeedResult {
    const type = asString(entry['type']) ?? '';
    const source = asString(entry['source']) ?? '';
    const status = asString(entry['status']) ?? '';
    const ts = toEpochMs(entry['created_at'], this.lastTs > 0 ? this.lastTs : Date.now());
    const stepIndex = asFiniteNumber(entry['step_index']);
    const events: FactEvent[] = [];
    const warnings: string[] = [];
    const stepBase = `${this.sessionId}:s${stepIndex ?? 'x'}`;

    const isEmptyErrorStep =
      type === 'ERROR_MESSAGE' && (asString(entry['content']) ?? '').trim().length === 0;
    const isKeepalivePingStep =
      (type === 'SYSTEM_MESSAGE' || type === 'USER_INPUT') &&
      isKeepaliveSystemMessage(asString(entry['content']) ?? '');
    const isKeepaliveAckStep =
      type === 'PLANNER_RESPONSE' &&
      this.pendingKeepalivePing &&
      (asArray(entry['tool_calls'])?.length ?? 0) === 0 &&
      isKeepaliveAckText(asString(entry['content']) ?? '');

    if (!isEmptyErrorStep && !isKeepalivePingStep && !isKeepaliveAckStep) {
      this.lastTs = Math.max(this.lastTs, ts);
    }

    switch (type) {
      case 'USER_INPUT': {
        const content = asString(entry['content']) ?? '';
        if (isKeepalivePingStep) {
          this.pendingKeepalivePing = true;
          this.lastKeepaliveAt = ts;
          return { events, warnings };
        }
        if (source !== 'USER_EXPLICIT') return { events, warnings };
        const text = cleanAgyUserContent(content);
        if (isNoisePrompt(text)) return { events, warnings };
        this.pendingKeepalivePing = false;
        this.lastKeepaliveAt = 0;
        const fact: UserPromptFact = {
          kind: 'user_prompt',
          id: this.uniqueId(`${stepBase}:prompt`),
          parentId: this.previousFactId,
          ts,
          text,
        };
        this.register(fact);
        events.push(fact);
        return { events, warnings };
      }

      case 'SYSTEM_MESSAGE': {
        const content = asString(entry['content']) ?? '';
        if (isKeepalivePingStep) {
          this.pendingKeepalivePing = true;
          this.lastKeepaliveAt = ts;
          return { events, warnings };
        }
        this.absorbCwd(content);
        const finishedTaskId = extractFinishedBackgroundTaskId(content);
        if (finishedTaskId !== undefined) {
          const pending = this.backgroundTasks.get(finishedTaskId);
          if (pending !== undefined) {
            this.backgroundTasks.delete(finishedTaskId);
            const isError =
              /Command exited with code [1-9]\d*/u.test(content) ||
              /Encountered error in step execution/u.test(content);
            this.emitFinishedPending(pending, stepBase, ts, content, '', isError, events);
          }
        }
        return { events, warnings };
      }

      case 'PLANNER_RESPONSE': {
        const toolCalls = asArray(entry['tool_calls']) ?? [];
        const content = asString(entry['content']) ?? '';
        const thinking = asString(entry['thinking']);
        const model = asString(entry['model']);
        if (isKeepaliveAckStep) {
          this.pendingKeepalivePing = false;
          this.lastKeepaliveAt = ts;
          return { events, warnings };
        }
        this.pendingKeepalivePing = false;
        this.lastKeepaliveAt = 0;
        if (toolCalls.length > 0) {
          if (content.trim().length > 0) {
            const progressNote: AssistantNoteFact = {
              kind: 'assistant_note',
              id: this.uniqueId(`${stepBase}:progress`),
              parentId: this.previousFactId,
              ts,
              text: summarize(content, NOTE_TEXT_LIMIT),
              hasThinking: thinking !== undefined && thinking.trim().length > 0,
              stopReason: 'tool_use',
              ...(model === undefined ? {} : { model }),
            };
            this.register(progressNote);
            events.push(progressNote);
          }
          const toolCallsTruncated = isFieldTruncated(entry['truncated_fields'], 'tool_calls');
          toolCalls.forEach((call, index) => {
            const planned = this.planToolCall(call, index, stepBase, ts, toolCallsTruncated);
            if (planned === undefined) return;
            this.queue.push({
              callIds: planned.callIds,
              targets: planned.startedFacts.map((fact) => fact.targetPath),
              tool: planned.tool,
              skipped: planned.skipped,
              ...(planned.isDaemon === true ? { isDaemon: true } : {}),
              startedAt: ts,
            });
            for (const fact of planned.extraFacts ?? []) {
              this.register(fact);
              events.push(fact);
            }
            for (const fact of planned.startedFacts) {
              this.register(fact);
              events.push(fact);
            }
          });
          return { events, warnings };
        }

        if (content.trim().length === 0) return { events, warnings };
        const note: AssistantNoteFact = {
          kind: 'assistant_note',
          id: this.uniqueId(`${stepBase}:note`),
          parentId: this.previousFactId,
          ts,
          text: summarize(content, NOTE_TEXT_LIMIT),
          hasThinking: thinking !== undefined && thinking.trim().length > 0,
          stopReason: 'stop',
          ...(model === undefined ? {} : { model }),
        };
        this.register(note);
        events.push(note);
        return { events, warnings };
      }

      case 'GENERIC': {
        const pending = this.queue.shift();
        const content = asString(entry['content']) ?? '';
        const errorText = asString(entry['error']) ?? '';

        // 若 manage_task（本身是 skipped 工具）强杀或发现某后台任务已取消/结束，
        // 必须在 skipped 早退之前清理 backgroundTasks，防止幽灵挂起。
        const terminatedBgId = extractTerminatedBackgroundTaskId(content);
        if (terminatedBgId !== undefined) {
          const bgPending = this.backgroundTasks.get(terminatedBgId);
          if (bgPending !== undefined) {
            this.backgroundTasks.delete(terminatedBgId);
            this.emitFinishedPending(bgPending, `${stepBase}:bg`, ts, content, '', false, events);
          }
        }

        if (pending === undefined || pending.skipped || pending.callIds.length === 0) {
          return { events, warnings };
        }

        // 后台任务尚未真正结束：挂到 backgroundTasks，保留 action_started 处于进行中状态，
        // 直到 SYSTEM_MESSAGE 报 `Task id "<id>" finished` 才发 action_finished。
        if (status === 'RUNNING' && pending.isDaemon !== true) {
          const bgTaskId = extractBackgroundTaskId(content);
          if (bgTaskId !== undefined) {
            this.backgroundTasks.set(bgTaskId, pending);
            return { events, warnings };
          }
        }

        const isError =
          status === 'ERROR' ||
          errorText.length > 0 ||
          /Command exited with code [1-9]\d*/u.test(content);
        this.emitFinishedPending(pending, stepBase, ts, content, errorText, isError, events);
        return { events, warnings };
      }

      case 'CHECKPOINT': {
        const tokensBefore = asFiniteNumber(entry['tokens_before'] ?? entry['tokensBefore']);
        const content = asString(entry['content']);
        const compaction: CompactionFact = {
          kind: 'compaction',
          id: this.uniqueId(`${stepBase}:compaction`),
          parentId: this.previousFactId,
          ts,
          ...(tokensBefore === undefined ? {} : { tokensBefore }),
          ...(content === undefined
            ? {}
            : { summarySnippet: summarize(content, ERROR_SUMMARY_LIMIT) }),
        };
        this.register(compaction);
        events.push(compaction);
        return { events, warnings };
      }

      default:
        return { events, warnings };
    }
  }

  // --------------------------------------------------------------------------
  // 工具调用计划
  // --------------------------------------------------------------------------

  private planToolCall(
    rawCall: unknown,
    index: number,
    stepBase: string,
    ts: number,
    toolCallsTruncated = false,
  ): PlannedCall | undefined {
    const call = asObject(rawCall);
    if (call === undefined) return undefined;

    const tool = asString(call['name']) ?? 'unknown';
    const rawArgs = asObject(call['args']);
    const args = decodeAgyArgs(rawArgs);
    const normalized = normalizeToolName(tool);
    const baseCallId = `${stepBase}#${index}`;
    this.absorbCwdFromArgs(args);

    // 纯状态工具：不入账，但要占位丢弃它自己的 GENERIC。
    if (STATE_TOOL_NAMES.has(normalized)) {
      if (normalized === 'update_steps') {
        const steps = parsePlanSteps(args['steps']);
        if (steps.length > 0) {
          const planFact: PlanUpdatedFact = {
            kind: 'plan_updated',
            id: this.uniqueId(`${stepBase}:plan-${index}`),
            parentId: this.previousFactId,
            ts,
            steps,
          };
          return { callIds: [], tool, skipped: true, startedFacts: [], extraFacts: [planFact] };
        }
      } else if (normalized === 'update_focus') {
        const focus = asString(args['focus']) ?? '';
        const detail = summarize(focus, FOCUS_DETAIL_LIMIT);
        if (detail.length > 0) {
          // 最近 focus 是重要的「它在干什么」信号，以 lifecycle 形式补一条。
          // 注意：该事实由调用方（tailer）收集，这里先暂存。
          this.pendingFocus = { detail, ts };
        }
      }
      return { callIds: [], tool, skipped: true, startedFacts: [] };
    }

    // apply_edits：一次多文件 → 多个 callId（每个文件带上自己的行数/符号统计）。
    if (AGY_APPLY_EDITS_TOOLS.has(normalized)) {
      const paths = extractEditPaths(args);
      if (paths.length > 0) {
        const stats = this.collectApplyEditsStats(args);
        const callIds = paths.map((_, position) =>
          paths.length === 1 ? baseCallId : `${baseCallId}#${position}`,
        );
        const startedFacts = paths.map((targetPath, position) => {
          const fileStats = stats.get(targetPath);
          return this.buildStarted({
            id: `${stepBase}:call-${index}#${position}`,
            ts,
            callId: callIds[position] ?? `${baseCallId}#${position}`,
            tool,
            category: 'mutate',
            targetPath,
            ...(fileStats === undefined
              ? {}
              : {
                  addedLines: fileStats.addedLines,
                  removedLines: fileStats.removedLines,
                  changedSymbols: fileStats.symbols,
                }),
          });
        });
        return { callIds, tool, skipped: false, startedFacts };
      }
      // 单文件形态（如 mcp_agy-fast_fast_write_file：Path + Content）：仍能拿到路径与统计。
      const singleTarget = pickTargetPath(args);
      const singleResolved =
        singleTarget === undefined ? undefined : absolutize(singleTarget, this.cwd) || undefined;
      const singleStats = analyzeAgyEditArgs(normalized, args, rawArgs, toolCallsTruncated);
      if (singleResolved !== undefined) {
        return {
          callIds: [baseCallId],
          tool,
          skipped: false,
          startedFacts: [
            this.buildStarted({
              id: `${stepBase}:call-${index}`,
              ts,
              callId: baseCallId,
              tool,
              category: 'mutate',
              targetPath: singleResolved,
              ...(singleStats === undefined
                ? {}
                : {
                    addedLines: singleStats.addedLines,
                    removedLines: singleStats.removedLines,
                    changedSymbols: singleStats.symbols,
                  }),
            }),
          ],
        };
      }
      // AGY 会截断超长 edits（JSON 不可解析），此时拿不到文件路径 —— 不告警，
      // 只发一条不带 targetPath 的 mutate 事实（动作数仍然准确）。
      return {
        callIds: [baseCallId],
        tool,
        skipped: false,
        startedFacts: [
          this.buildStarted({ id: `${stepBase}:call-${index}`, ts, callId: baseCallId, tool, category: 'mutate' }),
        ],
      };
    }

    // run_checks：多个命令 → 取最高优先级分类，command 记录全部命令。
    if (AGY_RUN_CHECKS_TOOLS.has(normalized)) {
      const command = extractChecksCommands(args);
      const category = this.classify('run_command', command.length > 0 ? { command } : undefined);
      return {
        callIds: [baseCallId],
        tool,
        skipped: false,
        startedFacts: [
          this.buildStarted({
            id: `${stepBase}:call-${index}`,
            ts,
            callId: baseCallId,
            tool,
            category,
            ...(command.length > 0 ? { command } : {}),
          }),
        ],
      };
    }

    // AGY 专用读类工具：显式 inspect（classifier 不认识 mcp_ 前缀）。
    if (AGY_INSPECT_TOOLS.has(normalized)) {
      const targetPath = firstAbsolutePath(args);
      return {
        callIds: [baseCallId],
        tool,
        skipped: false,
        startedFacts: [
          this.buildStarted({
            id: `${stepBase}:call-${index}`,
            ts,
            callId: baseCallId,
            tool,
            category: 'inspect',
            ...(targetPath === undefined ? {} : { targetPath }),
          }),
        ],
      };
    }

    // run_command / read_file / edit_file / write_file 及未知工具。
    const command = pickCommand(args);
    const targetPath = pickTargetPath(args);
    const resolvedTarget =
      targetPath === undefined ? undefined : absolutize(targetPath, this.cwd) || undefined;
    const editStats = analyzeAgyEditArgs(normalized, args, rawArgs, toolCallsTruncated);

    let category: ActionCategory;
    if (normalized === 'run_command' || normalized === 'run_shell_command') {
      category = this.classify('run_command', command === undefined ? undefined : { command });
    } else {
      category = this.classify(tool, args);
      if (category === 'other') {
        category = heuristicCategory(normalized);
      }
    }

    const isDaemon = isTruthyFlag(args['IsDaemon']) || isTruthyFlag(args['isDaemon']);

    return {
      callIds: [baseCallId],
      tool,
      skipped: false,
      ...(isDaemon ? { isDaemon: true } : {}),
      startedFacts: [
        this.buildStarted({
          id: `${stepBase}:call-${index}`,
          ts,
          callId: baseCallId,
          tool,
          category,
          ...(resolvedTarget === undefined ? {} : { targetPath: resolvedTarget }),
          ...(command === undefined ? {} : { command }),
          ...(editStats === undefined
            ? {}
            : {
                addedLines: editStats.addedLines,
                removedLines: editStats.removedLines,
                changedSymbols: editStats.symbols,
              }),
        }),
      ],
    };
  }

  private emitFinishedPending(
    pending: PendingToolCall,
    stepBase: string,
    ts: number,
    content: string,
    errorText: string,
    isError: boolean,
    events: FactEvent[],
  ): void {
    const parsedDuration = this.parseDuration(content);
    const durationMs =
      parsedDuration ?? (ts >= pending.startedAt ? ts - pending.startedAt : undefined);
    const errorSource = errorText.length > 0 ? errorText : content;
    const errorSummary = isError
      ? summarize(
          errorSource.trim().length > 0 ? stripAgyOutputNoise(errorSource) : `${pending.tool} 执行失败`,
          ERROR_SUMMARY_LIMIT,
        )
      : undefined;
    const errorFingerprint =
      errorSummary === undefined || errorSummary.length === 0
        ? undefined
        : this.normalizeFingerprint(errorSummary);
    const outputSummary = extractVerificationSummary(content, isError);
    const editLineDeltas = parseAppliedEditLineDeltas(content);

    pending.callIds.forEach((callId, index) => {
      const targets = pending.targets;
      const diffLines = resolveEditDiffLines(
        index < targets.length ? targets[index] : undefined,
        editLineDeltas,
      );
      const finished: ActionFinishedFact = {
        kind: 'action_finished',
        id: this.uniqueId(`${stepBase}:result#${index}`),
        parentId: this.previousFactId,
        ts,
        callId,
        tool: pending.tool,
        isError,
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(diffLines === undefined ? {} : { diffLines }),
        ...(isError && errorSummary !== undefined ? { errorSummary } : {}),
        ...(isError && errorFingerprint !== undefined && errorFingerprint.length > 0
          ? { errorFingerprint }
          : {}),
        ...(outputSummary === undefined ? {} : { outputSummary }),
      };
      this.register(finished);
      events.push(finished);
    });

    // apply_edits 附带的 inline `verify` 参数会在同一条 GENERIC 输出里打印
    // `Verify [PASS in 31408ms] \`npm run build ...\``：补发一条独立的 verify 起止事实，
    // 否则交付质检和仓库构建契约会看不到这次已经通过的编译验证。
    const inlineVerify = extractInlineVerifyResult(content);
    if (inlineVerify !== undefined) {
      const verifyCallId = `${stepBase}:inline-verify`;
      const verifyStartTs =
        inlineVerify.durationMs !== undefined && ts >= inlineVerify.durationMs
          ? Math.max(pending.startedAt, ts - inlineVerify.durationMs)
          : ts;
      const verifyStarted = this.buildStarted({
        id: `${stepBase}:inline-verify:start`,
        ts: verifyStartTs,
        callId: verifyCallId,
        tool: 'verify',
        category: 'verify',
        command: inlineVerify.command,
      });
      this.register(verifyStarted);
      events.push(verifyStarted);

      const verifyErrSummary = inlineVerify.passed
        ? undefined
        : summarize(stripAgyOutputNoise(content), ERROR_SUMMARY_LIMIT);
      const verifyFinished: ActionFinishedFact = {
        kind: 'action_finished',
        id: this.uniqueId(`${stepBase}:inline-verify:end`),
        parentId: this.previousFactId,
        ts,
        callId: verifyCallId,
        tool: 'verify',
        isError: !inlineVerify.passed,
        ...(inlineVerify.durationMs === undefined ? {} : { durationMs: inlineVerify.durationMs }),
        ...(inlineVerify.passed
          ? { outputSummary: '校验通过' }
          : verifyErrSummary === undefined
            ? {}
            : {
                errorSummary: verifyErrSummary,
                errorFingerprint: this.normalizeFingerprint(verifyErrSummary),
              }),
      };
      this.register(verifyFinished);
      events.push(verifyFinished);
    }
  }

  /**
   * apply_edits 的逐文件统计：`edits[].hunks[]` 里每对 target/replacement，
   * 以及 `edits[].create` 的全新文件内容，累加到该文件的 added/removed/符号
   * （同一个文件被多个 hunk 或多次 edits 命中时必顶累加，否则摘要会少报）。
   */
  private collectApplyEditsStats(args: JsonObject): Map<string, EditStats> {
    const stats = new Map<string, EditStats>();
    const cwd = asString(args['cwd']) ?? '';
    const edits = asArray(args['edits']);
    if (edits === undefined) return stats;

    const truncatedFiles = new Set<string>();
    for (const item of edits) {
      const obj = asObject(item);
      if (obj === undefined) continue;
      const pathValue = asString(obj['path']) ?? asString(obj['file']) ?? asString(obj['target']);
      if (pathValue === undefined || !isPlausibleFilePath(pathValue)) continue;
      const key = absolutize(pathValue, cwd);
      if (truncatedFiles.has(key)) continue;

      const create = asString(decodeAgyArgValue(obj['create']));
      if (create !== undefined) {
        if (isTruncatedAgyValue(create)) {
          truncatedFiles.add(key);
          stats.delete(key);
          continue;
        }
        accumulateEditStats(stats, key, undefined, create);
      }

      const hunks = asArray(obj['hunks']);
      if (hunks === undefined) continue;
      for (const rawHunk of hunks) {
        const hunk = asObject(rawHunk);
        if (hunk === undefined) continue;
        const oldText =
          asString(decodeAgyArgValue(hunk['target'])) ??
          asString(decodeAgyArgValue(hunk['Target']));
        const newText =
          asString(decodeAgyArgValue(hunk['replacement'])) ??
          asString(decodeAgyArgValue(hunk['Replacement']));
        if (isTruncatedAgyValue(oldText) || isTruncatedAgyValue(newText)) {
          truncatedFiles.add(key);
          stats.delete(key);
          break;
        }
        if (oldText === undefined && newText === undefined) continue;
        accumulateEditStats(stats, key, oldText, newText);
      }
    }
    return stats;
  }

  /** 取出并清空待发射的 focus（tailer 在每批末尾调用）。 */
  takePendingFocus(): { detail: string; ts: number } | undefined {
    const focus = this.pendingFocus;
    this.pendingFocus = undefined;
    return focus;
  }

  private buildStarted(seed: {
    id: string;
    ts: number;
    callId: string;
    tool: string;
    category: ActionCategory;
    targetPath?: string;
    command?: string;
    addedLines?: number;
    removedLines?: number;
    changedSymbols?: readonly string[];
  }): ActionStartedFact {
    return {
      kind: 'action_started',
      id: this.uniqueId(seed.id),
      parentId: this.previousFactId,
      ts: seed.ts,
      callId: seed.callId,
      tool: seed.tool,
      category: seed.category,
      ...(seed.targetPath === undefined ? {} : { targetPath: seed.targetPath }),
      ...(seed.command === undefined ? {} : { command: seed.command }),
      ...(seed.addedLines === undefined ? {} : { addedLines: seed.addedLines }),
      ...(seed.removedLines === undefined ? {} : { removedLines: seed.removedLines }),
      ...(seed.changedSymbols === undefined || seed.changedSymbols.length === 0
        ? {}
        : { changedSymbols: seed.changedSymbols }),
    };
  }

  // --------------------------------------------------------------------------
  // 工具函数
  // --------------------------------------------------------------------------

  private parseDuration(content: string): number | undefined {
    const created = /Created At:\s*([^\n]+)/u.exec(content);
    const completed = /Completed At:\s*([^\n]+)/u.exec(content);
    if (created === null || completed === null) return undefined;
    const start = Date.parse(created[1] ?? '');
    const end = Date.parse(completed[1] ?? '');
    if (!Number.isFinite(start) || !Number.isFinite(end)) return undefined;
    const delta = end - start;
    return delta > 0 ? delta : undefined;
  }

  private absorbCwd(text: string): void {
    if (this.cwd.length > 0) return;
    const match = /Workspace:\s*(\/[^\s"'<>\n]+)/u.exec(text);
    if (match === null) return;
    const candidate = match[1] ?? '';
    if (isUsableCwd(candidate)) this.cwd = candidate;
  }

  /** 从已解码的 tool args 里兜底推断工作目录（排除 AGY 私有目录）。 */
  private absorbCwdFromArgs(args: JsonObject): void {
    const cwd = asString(args['cwd']);
    if (cwd !== undefined && isUsableCwd(cwd)) {
      if (this.cwd.length === 0) this.cwd = cwd;
      return;
    }
    if (this.cwd.length > 0) return;
    for (const value of Object.values(args)) {
      for (const candidate of collectAbsolutePaths(value)) {
        if (isUsableCwd(candidate)) {
          this.cwd = candidate.startsWith('/') ? dirnameOf(candidate) : candidate;
          return;
        }
      }
    }
  }

  private register(fact: FactEvent): void {
    this.previousFactId = fact.id;
    this.lastTs = Math.max(this.lastTs, fact.ts);
  }

  private uniqueId(base: string): string {
    if (!this.seenFactIds.has(base)) {
      this.seenFactIds.add(base);
      return base;
    }
    let suffix = 2;
    for (;;) {
      const candidate = `${base}~${suffix}`;
      if (!this.seenFactIds.has(candidate)) {
        this.seenFactIds.add(candidate);
        return candidate;
      }
      suffix += 1;
    }
  }
}

// ============================================================================
// 纯函数入口（整段解析 / 测试）
// ============================================================================

export function parseAntigravityTranscript(
  content: string,
  options?: AntigravityParserOptions,
): { readonly sessionId: string; readonly cwd: string; readonly events: readonly FactEvent[]; readonly warnings: readonly string[] } {
  const parser = new AntigravityTranscriptParser(options);
  const result = parser.feed(content);
  return {
    sessionId: options?.sessionId ?? 'unknown-agy-session',
    cwd: parser.knownCwd,
    events: result.events,
    warnings: result.warnings,
  };
}

// ============================================================================
// 内部小工具
// ============================================================================

/** AGY 的工具结果前面总拼着 `Created At / Completed At / Command output:` 噪音，报错摘要里应剔掉。 */
function stripAgyOutputNoise(text: string): string {
  return text
    .replace(/^\s*(?:Created At|Completed At):.*$/gmu, '')
    .replace(/^\s*Command output:\s*$/gmu, '')
    .trim();
}

function normalizeToolName(tool: string): string {
  return tool
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/gu, '_')
    .replace(/_+/gu, '_')
    .replace(/^_|_$/gu, '');
}

function heuristicCategory(normalizedTool: string): ActionCategory {
  if (/(?:apply|edit|write|patch|replace|create|delete|remove)/u.test(normalizedTool)) {
    return 'mutate';
  }
  if (/(?:check|test|lint|verify|build|typecheck)/u.test(normalizedTool)) {
    return 'verify';
  }
  if (/(?:read|search|outline|view|list|glob|grep|index)/u.test(normalizedTool)) {
    return 'inspect';
  }
  return 'other';
}

function pickCommand(args: JsonObject): string | undefined {
  for (const key of ['CommandLine', 'command', 'cmd', 'commandLine', 'command_line']) {
    const value = asString(args[key]);
    if (value !== undefined && value.trim().length > 0) return value;
  }
  const array = asArray(args['commands']);
  if (array !== undefined) {
    const command = extractChecksCommands({ commands: array });
    if (command.length > 0) return command;
  }
  return undefined;
}

function pickTargetPath(args: JsonObject): string | undefined {
  for (const key of ['Path', 'path', 'file', 'filePath', 'file_path', 'target', 'target_file']) {
    const value = asString(args[key]);
    if (value !== undefined && value.trim().length > 0) return value;
  }
  const paths = asArray(args['paths']);
  if (paths !== undefined) {
    for (const item of paths) {
      const value = asString(item);
      if (value !== undefined && value.trim().length > 0) return value;
    }
  }
  return undefined;
}

/** run_checks 的 commands 是 [{ name, command }]，commands 也可能是字符串数组。 */
function extractChecksCommands(args: JsonObject): string {
  const raw = asArray(args['commands']);
  if (raw === undefined) {
    const single = asString(args['command']);
    return single ?? '';
  }
  const commands: string[] = [];
  for (const item of raw) {
    if (typeof item === 'string') {
      if (item.trim().length > 0) commands.push(item);
      continue;
    }
    const obj = asObject(item);
    const command = asString(obj?.['command']);
    if (command !== undefined && command.trim().length > 0) commands.push(command);
  }
  return commands.join('\n');
}

/**
 * 路径合法性：hunk 里的 `target` 是源码片段（可能包含 `$VAR`、引号、换行），不是文件路径。
 * 宁可少记一个 targetPath，也不能把 `cp "$BIN" "$APP/MacOS/$APP_NAME"` 当改动文件。
 */
function isPlausibleFilePath(value: string): boolean {
  if (value.length === 0 || value.length > 260) return false;
  if (isTruncatedAgyValue(value)) return false;
  if (/[\n\r]/u.test(value)) return false;
  if (value.includes('$') || value.includes('"')) return false;
  return true;
}

function isFieldTruncated(truncatedFields: unknown, field: string): boolean {
  const list = asArray(truncatedFields);
  return list !== undefined && list.some((item) => item === field);
}

function normalizePlanStepStatus(value: unknown): PlanStepStatus {
  if (typeof value === 'string' && VALID_PLAN_STEP_STATUSES.has(value)) {
    return value as PlanStepStatus;
  }
  return 'pending';
}

function parsePlanSteps(rawSteps: unknown): readonly PlanStepItem[] {
  const array = asArray(rawSteps) ?? asArray(decodeAgyArgValue(rawSteps));
  if (array === undefined) return [];
  const items: PlanStepItem[] = [];
  for (const entry of array) {
    if (items.length >= MAX_PLAN_STEPS) break;
    const obj = asObject(entry);
    if (obj === undefined) continue;
    const rawTitle = asString(obj['title']);
    if (rawTitle === undefined || rawTitle.trim().length === 0) continue;
    const title = summarize(rawTitle, PLAN_STEP_TITLE_LIMIT);
    if (title.length === 0) continue;
    items.push({
      title,
      status: normalizePlanStepStatus(obj['status']),
    });
  }
  return items;
}

/**
 * 解析 apply_edits 的 GENERIC 输出里的逐文件行数变化：
 *
 * ```
 * Applied edits to 2 file(s):
 * - src/domain/code-change-analyzer.ts: updated (1 match), lines +6
 * - src/domain/turn-projector.ts: created, lines +230
 * - src/foo.ts: updated (2 matches), lines -4
 * ```
 *
 * 返回 `相对路径 -> 净增行数（正增负删）`。同一文件多行出现时累加。
 */
function parseAppliedEditLineDeltas(content: string): Map<string, number> {
  const deltas = new Map<string, number>();
  if (content.length === 0) return deltas;
  for (const rawLine of content.split('\n')) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    // 只认 `- path: ... lines +6` / `- path: ... lines -4` 这种逐文件明细行。
    const deltaMatch = /(?:^|[\s,;(])lines?\s*([+-]\d+)\b/u.exec(line);
    if (deltaMatch === null) continue;
    const delta = Number.parseInt(deltaMatch[1] ?? '', 10);
    if (!Number.isFinite(delta) || delta === 0) continue;
    const filePath = editDetailPathOf(line, deltaMatch.index);
    if (filePath === undefined || !isPlausibleFilePath(filePath)) continue;
    deltas.set(filePath, (deltas.get(filePath) ?? 0) + delta);
  }
  return deltas;
}

/** 从明细行里切出文件路径：取 `lines +N` 之前的部分，去掉列表符，留第一个 `:` 前面的路径。 */
function editDetailPathOf(line: string, linesIndex: number): string | undefined {
  const head = line.slice(0, Math.max(0, linesIndex)).replace(/^\s*[-*•]\s*/u, '');
  const colon = head.indexOf(':');
  if (colon <= 0) return undefined;
  const candidate = head.slice(0, colon).trim();
  return candidate.length === 0 ? undefined : candidate;
}

function normalizePathKey(filePath: string): string {
  return filePath.trim().replace(/\\/gu, '/').replace(/\/+$/u, '');
}

/** 把 GENERIC 里报的相对路径对回 action_started 的绝对目标路径（后缀匹配）。 */
function resolveEditDiffLines(
  targetPath: string | undefined,
  deltas: ReadonlyMap<string, number>,
): number | undefined {
  if (targetPath === undefined || deltas.size === 0) return undefined;
  const target = normalizePathKey(targetPath);
  for (const [reported, delta] of deltas) {
    const normalized = normalizePathKey(reported);
    if (normalized.length === 0) continue;
    if (target === normalized || target.endsWith(`/${normalized}`)) {
      return delta;
    }
  }
  return undefined;
}

/**
 * 单文件 0-Token 改动统计累加器：多 hunk / 多次 edits 必顶累加。
 */
interface EditStats {
  addedLines: number;
  removedLines: number;
  symbols: string[];
}

function newEditStats(): EditStats {
  return { addedLines: 0, removedLines: 0, symbols: [] };
}

function accumulateEditStats(
  stats: Map<string, EditStats>,
  path: string,
  oldText: string | undefined,
  newText: string | undefined,
): void {
  if (isTruncatedAgyValue(oldText) || isTruncatedAgyValue(newText)) {
    return;
  }
  const analysis = analyzeCodeEdit(oldText, newText);
  if (analysis.addedLines === 0 && analysis.removedLines === 0 && analysis.changedSymbols.length === 0) {
    return;
  }
  const existing = stats.get(path) ?? newEditStats();
  existing.addedLines += analysis.addedLines;
  existing.removedLines += analysis.removedLines;
  for (const symbol of analysis.changedSymbols) {
    if (existing.symbols.includes(symbol)) continue;
    if (existing.symbols.length >= MAX_CHANGED_SYMBOLS) break;
    existing.symbols.push(symbol);
  }
  stats.set(path, existing);
}

/** 写类工具（内容全新建）。 */
const AGY_WRITE_CONTENT_KEYS: readonly string[] = [
  'Content',
  'content',
  'FileContent',
  'fileContent',
  'Text',
];

/** 改类工具的旧/新文本键（edit_file 的 `Target` / `Replacement` 与 AGY 原生名字）。 */
const AGY_EDIT_OLD_KEYS: readonly string[] = [
  'Target',
  'targetContent',
  'TargetContent',
  'old_string',
  'oldText',
  'OldText',
];

const AGY_EDIT_NEW_KEYS: readonly string[] = [
  'Replacement',
  'replacementContent',
  'ReplacementContent',
  'new_string',
  'newText',
  'NewText',
];

function firstAgyString(args: JsonObject, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    // 顶层的值已由 decodeAgyArgs() 解包过；只有非字符串（嵌套数组/对象里仍是字符串化 JSON）才再解一层。
    const raw = args[key];
    const direct = asString(raw);
    if (direct !== undefined) return direct;
    const decoded = asString(decodeAgyArgValue(raw));
    if (decoded !== undefined) return decoded;
  }
  return undefined;
}

function hasUnclosedRawJsonString(rawArgs: JsonObject | undefined, keys: readonly string[]): boolean {
  if (rawArgs === undefined) return false;
  for (const key of keys) {
    const raw = asString(rawArgs[key]);
    if (raw === undefined) continue;
    const trimmed = raw.trim();
    if (trimmed.startsWith('"') && decodeStringLiteral(trimmed) === undefined) {
      return true;
    }
  }
  return false;
}

/**
 * edit_file / write_file / multi_replace_file_content 等单文件写类工具 → 0-Token 统计。
 * `ReplacementChunks` 是 AGY 多段替换的真实形态，逐段累加。
 */
function analyzeAgyEditArgs(
  normalizedTool: string,
  args: JsonObject,
  rawArgs?: JsonObject,
  toolCallsTruncated = false,
): EditStats | undefined {
  const stats = new Map<string, EditStats>();
  const key = '<tool>';

  const content = firstAgyString(args, AGY_WRITE_CONTENT_KEYS);
  if (content !== undefined) {
    if (
      isTruncatedAgyValue(content) ||
      (toolCallsTruncated && hasUnclosedRawJsonString(rawArgs, AGY_WRITE_CONTENT_KEYS))
    ) {
      return undefined;
    }
    accumulateEditStats(stats, key, undefined, content);
  }

  const chunks =
    asArray(args['ReplacementChunks']) ??
    asArray(args['replacementChunks']) ??
    asArray(args['Replacements']);

  if (chunks !== undefined) {
    for (const rawChunk of chunks) {
      const chunk = asObject(rawChunk);
      if (chunk === undefined) continue;
      const oldText = firstAgyString(chunk, AGY_EDIT_OLD_KEYS);
      const newText = firstAgyString(chunk, AGY_EDIT_NEW_KEYS);
      if (isTruncatedAgyValue(oldText) || isTruncatedAgyValue(newText)) {
        return undefined;
      }
      accumulateEditStats(stats, key, oldText, newText);
    }
  } else if (/(?:edit|replace|patch|str_replace)/u.test(normalizedTool)) {
    const oldText = firstAgyString(args, AGY_EDIT_OLD_KEYS);
    const newText = firstAgyString(args, AGY_EDIT_NEW_KEYS);
    if (
      isTruncatedAgyValue(oldText) ||
      isTruncatedAgyValue(newText) ||
      (toolCallsTruncated &&
        (hasUnclosedRawJsonString(rawArgs, AGY_EDIT_OLD_KEYS) ||
          hasUnclosedRawJsonString(rawArgs, AGY_EDIT_NEW_KEYS)))
    ) {
      return undefined;
    }
    if (oldText !== undefined || newText !== undefined) {
      accumulateEditStats(stats, key, oldText, newText);
    }
  }

  const merged = stats.get(key);
  return merged === undefined ? undefined : merged;
}

/**
 * apply_edits 的目标文件：edits 是 `[{ hunks|create, path }, ...]`，
 * path 相对 args.cwd。AGY 会截断超长 edits（JSON 不可解析），此时用正则兜底。
 *
 * 兜底正则只认 `"path"` / `"file"`：**严禁匹配 `"target"`** —— 那是 hunk 里的源码片段。
 */
function extractEditPaths(args: JsonObject): string[] {
  const cwd = asString(args['cwd']) ?? '';
  const paths: string[] = [];
  const pushTarget = (value: string | undefined): void => {
    if (value === undefined) return;
    if (!isPlausibleFilePath(value)) return;
    const resolved = absolutize(value, cwd);
    if (resolved.length > 0 && !paths.includes(resolved)) paths.push(resolved);
  };

  const rawEdits = args['edits'];
  if (Array.isArray(rawEdits)) {
    for (const item of rawEdits) {
      const obj = asObject(item);
      if (obj === undefined) continue;
      pushTarget(asString(obj['path']) ?? asString(obj['file']) ?? asString(obj['target']));
    }
    return paths;
  }
  if (typeof rawEdits === 'string') {
    const pattern = /"(?:path|file)"\s*:\s*("(?:[^"\\]|\\.)*")/gu;
    let match = pattern.exec(rawEdits);
    while (match !== null) {
      const literal = match[1];
      if (literal !== undefined) pushTarget(decodeStringLiteral(literal));
      match = pattern.exec(rawEdits);
    }
  }
  return paths;
}

function collectAbsolutePaths(value: unknown, depth = 0): string[] {
  if (depth > 3) return [];
  if (typeof value === 'string') {
    return /^\/[^\s"'<>]+$/u.test(value) ? [value] : [];
  }
  const array = asArray(value);
  if (array !== undefined) {
    return array.flatMap((item) => collectAbsolutePaths(item, depth + 1));
  }
  const obj = asObject(value);
  if (obj !== undefined) {
    return Object.values(obj).flatMap((item) => collectAbsolutePaths(item, depth + 1));
  }
  return [];
}

function firstAbsolutePath(args: JsonObject): string | undefined {
  const direct = pickTargetPath(args);
  if (direct !== undefined) return absolutize(direct, '');
  for (const value of Object.values(args)) {
    for (const candidate of collectAbsolutePaths(value)) {
      if (isUsableCwd(candidate)) return candidate;
    }
  }
  return undefined;
}

function dirnameOf(filePath: string): string {
  const index = filePath.lastIndexOf('/');
  return index > 0 ? filePath.slice(0, index) : filePath;
}
