// ============================================================================
// Antigravity (AGY) 实时增量尾随监听适配器（LiveIngestionPort 的 AGY 实现）
//
// 与 PiLiveTailer 完全同构的「只读观测」：不写 AGY 任何文件、不装 hook、不改配置。
//
// 数据来源两条：
//   1) conversation_summaries.db（只读）→ 有哪些会话、工作区、真实运行状态；
//   2) brain/<convId>/.system_generated/logs/transcript.jsonl → 原子步骤日志。
//
// 每轮 poll：
//   a) 从 DB 取近期会话；DB 不可用（为空）时兜底扫描 brain/*/ 下的 transcript；
//   b) 每个会话按 byte-offset 增量读取，首次读取 emit session_meta（reset=true）；
//   c) 权威状态同步：用 DB 的 isRunning 修正 liveState —— AGY 在 `hc wait`
//      等子进程时 transcript 可能长时间没有新行，只有 DB 知道它仍在运行，
//      这也是本适配器相对纯日志尾随的关键增量价值。
// ============================================================================

import { existsSync, statSync } from 'node:fs';
import { open, readdir, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { ActionCategory, FactEvent, LifecycleState } from '../../domain/types.js';
import type { LiveFactsBatch, LiveIngestionPort } from '../../ports/live.js';
import {
  extractMatchingLinesChunked,
  readFileLinesChunked,
} from '../shared/chunked-file-reader.js';
import {
  ANTIGRAVITY_AGENT_TYPE,
  AntigravityTranscriptParser,
  type AntigravityParserOptions,
} from './parser.js';
import {
  defaultAntigravityRoot,
  defaultAntigravityDbPath,
  readAntigravityConversations,
  readAntigravityConversationsDetailed,
  type AntigravityConversationMeta,
  type AntigravityDbReadResult,
  type AntigravityDbReaderOptions,
} from './db-reader.js';

const DEFAULT_POLL_INTERVAL_MS = 1200;
const DEFAULT_IDLE_BACKOFF_START_MS = 5 * 60 * 1000;
const BACKOFF_STEP_1_MS = 3_000;
const BACKOFF_STEP_2_MS = 10_000;
const DEFAULT_ACTIVE_WINDOW_MS = 12 * 60 * 60 * 1000;
const DEFAULT_MAX_ACTIVE_CONVERSATIONS = 28;
const MAX_GIT_ROOT_CACHE_SIZE = 512;
const STALE_RUNNING_TRANSCRIPT_MS = 45 * 60 * 1000;
const DEFAULT_MAX_FULL_TRANSCRIPT_BYTES = 4 * 1024 * 1024;
const DEFAULT_TAIL_WINDOW_BYTES = 2 * 1024 * 1024;
const TAIL_BOUNDARY_SCAN_CHUNK_BYTES = 64 * 1024;
const TRANSCRIPT_SEGMENTS: readonly string[] = ['.system_generated', 'logs', 'transcript.jsonl'];
const FULL_TRANSCRIPT_FILENAME = 'transcript_full.jsonl';
const TRUNCATED_FIELDS_MARKER = '"truncated_fields"';
const TOOL_CALLS_MARKER = '"tool_calls"';
const NEWLINE = 0x0a;
/**
 * 「向用户提问」类工具：在途时 AGY 真正在等的是**用户回答**，
 * 不能报成 `executing_tool`（否则灵动岛会写「正在调用 ask_question」，还带计时器误导）。
 */
const USER_QUESTION_TOOLS: ReadonlySet<string> = new Set(['ask_question', 'ask_user']);
const WAITING_ANSWER_DETAIL = '等待你回答问题';
const COMPACTING_DETAIL = '压缩上下文';

function isUserQuestionTool(toolName: string): boolean {
  return USER_QUESTION_TOOLS.has(toolName.trim().toLowerCase());
}

export interface AntigravityLiveTailerOptions {
  /** AGY 根目录，默认 `~/.gemini/antigravity`。 */
  readonly antigravityRoot?: string;
  /** conversation_summaries.db 路径，默认 `<antigravityRoot>/conversation_summaries.db`。 */
  readonly dbPath?: string;
  /** 轮询间隔（毫秒），默认 1200。 */
  readonly pollIntervalMs?: number;
  /** 空闲退避起始阈值（毫秒），默认 5 分钟。 */
  readonly idleBackoffStartMs?: number;
  /** 只跟踪最近该窗口内修改过的会话，默认 12 小时。 */
  readonly activeWindowMs?: number;
  /** 同时跟踪的活跃会话上限，默认 28。 */
  readonly maxActiveConversations?: number;
  /** 首次全量重放与 `transcript_full.jsonl` 补读的大小阈值（字节），默认 4 MB。 */
  readonly maxFullTranscriptBytes?: number;
  /** 超出阈值时从文件末尾回放的窗口大小（字节），默认 2 MB。 */
  readonly tailWindowBytes?: number;
  readonly classifyAction?: (tool: string, args?: Record<string, unknown>) => ActionCategory;
  readonly normalizeErrorFingerprint?: (text: string) => string;
  readonly readConversations?: (
    options?: AntigravityDbReaderOptions,
  ) => readonly AntigravityConversationMeta[];
  readonly now?: () => number;
}

interface ConversationTarget {
  readonly conversationId: string;
  readonly transcriptPath: string;
  readonly cwd: string;
  /** undefined = 状态未知（兜底扫描发现，DB 里没有记录）。 */
  readonly isRunning?: boolean;
  readonly parentConversationId?: string;
  readonly title?: string;
}

interface ConversationCursor {
  readonly conversationId: string;
  readonly transcriptPath: string;
  parser: AntigravityTranscriptParser;
  /** DB 提供的权威 cwd（空串表示未知，回退 parser 推断值）。 */
  cwd: string;
  parentConversationId?: string;
  title?: string;
  byteOffset: number;
  remainder: Buffer;
  lineCount: number;
  lastMtimeMs: number;
  lastSize: number;
  ready: boolean;
  /** 最近一次发射的 lifecycle 状态，用于「状态变化才补事件」。 */
  lastLifecycleState?: LifecycleState;
}

interface TruncatedLineCandidate {
  readonly index: number;
  readonly lineNumber: number;
  readonly stepIndex?: number;
}

function countNewlines(text: string): number {
  let count = 0;
  let index = -1;
  while ((index = text.indexOf('\n', index + 1)) !== -1) {
    count += 1;
  }
  return count;
}

function parseJsonObject(line: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(line) as unknown;
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // 忽略损坏行，由外层降级处理。
  }
  return undefined;
}

function extractTruncatedToolCallCandidate(
  line: string,
  index: number,
  lineNumber: number,
): TruncatedLineCandidate | undefined {
  if (!line.includes(TRUNCATED_FIELDS_MARKER) || !line.includes(TOOL_CALLS_MARKER)) {
    return undefined;
  }
  const trimmed = line.trim();
  if (trimmed.length === 0) return undefined;
  const entry = parseJsonObject(trimmed);
  if (entry === undefined) return undefined;
  const truncatedFields = entry['truncated_fields'];
  if (!Array.isArray(truncatedFields) || !truncatedFields.includes('tool_calls')) return undefined;
  const rawStep = entry['step_index'];
  const stepIndex = typeof rawStep === 'number' && Number.isFinite(rawStep) ? rawStep : undefined;
  return {
    index,
    lineNumber,
    ...(stepIndex === undefined ? {} : { stepIndex }),
  };
}

async function resolveTailStartOffset(
  filePath: string,
  fileSize: number,
  maxFullTranscriptBytes: number,
  tailWindowBytes: number,
): Promise<number> {
  if (fileSize <= maxFullTranscriptBytes) {
    return 0;
  }
  const effectiveWindow = Math.min(tailWindowBytes, maxFullTranscriptBytes);
  const rawStart = Math.max(0, fileSize - effectiveWindow);
  if (rawStart === 0) {
    return 0;
  }

  let handle;
  try {
    handle = await open(filePath, 'r');
    const chunk = Buffer.allocUnsafe(TAIL_BOUNDARY_SCAN_CHUNK_BYTES);
    let pos = rawStart;
    while (pos < fileSize) {
      const toRead = Math.min(chunk.length, fileSize - pos);
      const { bytesRead } = await handle.read(chunk, 0, toRead, pos);
      if (bytesRead <= 0) {
        break;
      }
      const nlIdx = chunk.subarray(0, bytesRead).indexOf(NEWLINE);
      if (nlIdx >= 0) {
        return pos + nlIdx + 1;
      }
      pos += bytesRead;
    }
    return rawStart;
  } catch {
    return 0;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function fetchHydratedLinesByLineNumber(
  transcriptPath: string,
  candidates: readonly TruncatedLineCandidate[],
  maxFullTranscriptBytes = DEFAULT_MAX_FULL_TRANSCRIPT_BYTES,
): Promise<Map<number, string>> {
  const result = new Map<number, string>();
  if (candidates.length === 0) return result;

  const neededSteps = new Set<number>();
  const neededLines = new Set<number>();
  for (const candidate of candidates) {
    if (candidate.stepIndex !== undefined) {
      neededSteps.add(candidate.stepIndex);
    } else {
      neededLines.add(candidate.lineNumber);
    }
  }

  const maxMatches = neededSteps.size + neededLines.size;
  if (maxMatches === 0) return result;

  const fullPath = path.join(path.dirname(transcriptPath), FULL_TRANSCRIPT_FILENAME);
  const matches = await extractMatchingLinesChunked(
    fullPath,
    (line, lineNumber) => {
      const trimmed = line.trim();
      if (trimmed.length === 0) return undefined;
      if (neededSteps.size > 0 && trimmed.includes('"step_index"')) {
        const entry = parseJsonObject(trimmed);
        const rawStep = entry?.['step_index'];
        if (typeof rawStep === 'number' && Number.isFinite(rawStep) && neededSteps.has(rawStep)) {
          return rawStep;
        }
      }
      if (neededLines.has(lineNumber)) {
        const entry = parseJsonObject(trimmed);
        if (entry !== undefined) {
          return -lineNumber;
        }
      }
      return undefined;
    },
    maxMatches,
    maxFullTranscriptBytes,
  );

  for (const candidate of candidates) {
    if (candidate.stepIndex !== undefined) {
      const matched = matches.get(candidate.stepIndex);
      if (matched !== undefined) {
        result.set(candidate.lineNumber, matched);
      }
    } else {
      const fallback = matches.get(-candidate.lineNumber);
      if (fallback !== undefined) {
        result.set(candidate.lineNumber, fallback);
      }
    }
  }

  return result;
}

async function hydrateTruncatedToolCallLines(
  transcriptPath: string,
  completeText: string,
  startLineNumber: number,
): Promise<string> {
  // 零热路径损耗：99% 正常批次不含这两个标记，直接原样返回、不做 split 与磁盘 I/O。
  if (!completeText.includes(TRUNCATED_FIELDS_MARKER) || !completeText.includes(TOOL_CALLS_MARKER)) {
    return completeText;
  }

  const lines = completeText.split('\n');
  const candidates: TruncatedLineCandidate[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const candidate = extractTruncatedToolCallCandidate(lines[i] ?? '', i, startLineNumber + i);
    if (candidate !== undefined) {
      candidates.push(candidate);
    }
  }

  if (candidates.length === 0) {
    return completeText;
  }

  const hydratedByLineNumber = await fetchHydratedLinesByLineNumber(transcriptPath, candidates);
  if (hydratedByLineNumber.size === 0) {
    return completeText;
  }

  let replaced = false;
  for (const candidate of candidates) {
    const matched = hydratedByLineNumber.get(candidate.lineNumber);
    if (matched !== undefined) {
      lines[candidate.index] = matched;
      replaced = true;
    }
  }

  return replaced ? lines.join('\n') : completeText;
}

function createParserForCursor(
  conversationId: string,
  cwd: string,
  parentConversationId: string | undefined,
  parserOptions: AntigravityParserOptions,
): AntigravityTranscriptParser {
  return new AntigravityTranscriptParser({
    ...parserOptions,
    sessionId: conversationId,
    cwd,
    ...(parentConversationId === undefined ? {} : { parentSessionId: parentConversationId }),
  });
}

function createCursor(target: ConversationTarget, parserOptions: AntigravityParserOptions): ConversationCursor {
  return {
    conversationId: target.conversationId,
    transcriptPath: target.transcriptPath,
    parser: createParserForCursor(
      target.conversationId,
      target.cwd,
      target.parentConversationId,
      parserOptions,
    ),
    cwd: target.cwd,
    ...(target.parentConversationId === undefined ? {} : { parentConversationId: target.parentConversationId }),
    ...(target.title === undefined ? {} : { title: target.title }),
    byteOffset: 0,
    remainder: Buffer.alloc(0),
    lineCount: 0,
    lastMtimeMs: -1,
    lastSize: -1,
    ready: false,
  };
}

export class AntigravityLiveTailer implements LiveIngestionPort {
  private readonly antigravityRoot: string;
  private readonly dbPath: string;
  private readonly pollIntervalMs: number;
  private readonly idleBackoffStartMs: number;
  private readonly activeWindowMs: number;
  private readonly maxActiveConversations: number;
  private readonly maxFullTranscriptBytes: number;
  private readonly tailWindowBytes: number;
  private readonly parserOptions: AntigravityParserOptions;
  private readonly readConversations: (
    options?: AntigravityDbReaderOptions,
  ) => readonly AntigravityConversationMeta[];
  private readonly usesDefaultDbReader: boolean;
  private readonly now: () => number;

  private readonly tracked = new Map<string, ConversationCursor>();
  private readonly gitRootCache = new Map<string, string>();

  private cachedDbSignature: string | undefined;
  private cachedDbResult: AntigravityDbReadResult | undefined;
  private lastGoodDbMetas: readonly AntigravityConversationMeta[] | undefined;
  private hasInitializedDbGate = false;

  private onBatch: ((batch: LiveFactsBatch) => void) | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private currentScheduledDelayMs = 0;
  private lastActivityAtMs = 0;
  private pendingWake = false;
  private ticking = false;
  private running = false;

  constructor(options?: AntigravityLiveTailerOptions) {
    this.antigravityRoot = options?.antigravityRoot ?? defaultAntigravityRoot();
    this.dbPath = options?.dbPath ?? defaultAntigravityDbPath(this.antigravityRoot);
    this.pollIntervalMs =
      options?.pollIntervalMs !== undefined && options.pollIntervalMs > 0
        ? Math.floor(options.pollIntervalMs)
        : DEFAULT_POLL_INTERVAL_MS;
    this.idleBackoffStartMs =
      options?.idleBackoffStartMs !== undefined &&
      Number.isFinite(options.idleBackoffStartMs) &&
      options.idleBackoffStartMs > 0
        ? Math.floor(options.idleBackoffStartMs)
        : DEFAULT_IDLE_BACKOFF_START_MS;
    this.activeWindowMs =
      options?.activeWindowMs !== undefined && options.activeWindowMs > 0
        ? Math.floor(options.activeWindowMs)
        : DEFAULT_ACTIVE_WINDOW_MS;
    this.maxActiveConversations =
      options?.maxActiveConversations !== undefined && options.maxActiveConversations > 0
        ? Math.floor(options.maxActiveConversations)
        : DEFAULT_MAX_ACTIVE_CONVERSATIONS;
    this.maxFullTranscriptBytes =
      options?.maxFullTranscriptBytes !== undefined &&
      Number.isFinite(options.maxFullTranscriptBytes) &&
      options.maxFullTranscriptBytes > 0
        ? Math.floor(options.maxFullTranscriptBytes)
        : DEFAULT_MAX_FULL_TRANSCRIPT_BYTES;
    this.tailWindowBytes =
      options?.tailWindowBytes !== undefined &&
      Number.isFinite(options.tailWindowBytes) &&
      options.tailWindowBytes > 0
        ? Math.floor(options.tailWindowBytes)
        : DEFAULT_TAIL_WINDOW_BYTES;
    this.usesDefaultDbReader = options?.readConversations === undefined;
    this.readConversations = options?.readConversations ?? readAntigravityConversations;
    this.now = options?.now ?? (() => Date.now());
    this.parserOptions = {
      ...(options?.classifyAction === undefined ? {} : { classifyAction: options.classifyAction }),
      ...(options?.normalizeErrorFingerprint === undefined
        ? {}
        : { normalizeErrorFingerprint: options.normalizeErrorFingerprint }),
    };
  }

  // --------------------------------------------------------------------------
  // LiveIngestionPort
  // --------------------------------------------------------------------------

  async start(onBatch: (batch: LiveFactsBatch) => void): Promise<void> {
    if (this.running) return;
    this.onBatch = onBatch;
    this.running = true;
    this.lastActivityAtMs = this.now();
    this.pendingWake = false;

    await this.tick();

    if (!this.running) return;
    this.scheduleNextTick(this.computeNextDelayMs());
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.currentScheduledDelayMs = 0;
    this.pendingWake = false;
    this.onBatch = undefined;
    this.ticking = false;
    this.tracked.clear();
    this.gitRootCache.clear();
    this.cachedDbSignature = undefined;
    this.cachedDbResult = undefined;
    this.lastGoodDbMetas = undefined;
    this.hasInitializedDbGate = false;
  }

  wake(): void {
    this.recordActivity();
    if (!this.running) return;
    if (this.ticking) {
      this.pendingWake = true;
      return;
    }
    this.scheduleNextTick(0);
  }

  async watchFile(_filePath: string): Promise<void> {
    this.recordActivity();
    if (!this.running) return;
    if (this.ticking) {
      this.pendingWake = true;
      return;
    }
    if (this.currentScheduledDelayMs > this.pollIntervalMs) {
      this.scheduleNextTick(0);
    }
  }

  /** 测试 / 手动触发一次完整轮询（不等待定时器）。 */
  async pollOnce(): Promise<void> {
    await this.tick();
  }

  private recordActivity(): void {
    this.lastActivityAtMs = Math.max(this.lastActivityAtMs, this.now());
  }

  private computeNextDelayMs(): number {
    const idleMs = Math.max(0, this.now() - this.lastActivityAtMs);
    if (idleMs >= this.idleBackoffStartMs * 2) {
      return Math.max(this.pollIntervalMs, BACKOFF_STEP_2_MS);
    }
    if (idleMs >= this.idleBackoffStartMs) {
      return Math.max(this.pollIntervalMs, BACKOFF_STEP_1_MS);
    }
    return this.pollIntervalMs;
  }

  private scheduleNextTick(delayMs: number): void {
    if (!this.running) return;
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.currentScheduledDelayMs = delayMs;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.runScheduledTick();
    }, delayMs);
    // 不让轮询定时器把宿主进程（CLI / 测试）钉住不退出。
    const timer = this.timer as { unref?: () => void };
    timer.unref?.();
  }

  private async runScheduledTick(): Promise<void> {
    if (!this.running) return;
    await this.tick();
    if (!this.running) return;
    if (this.pendingWake) {
      this.pendingWake = false;
      this.scheduleNextTick(0);
      return;
    }
    if (this.timer === undefined) {
      this.scheduleNextTick(this.computeNextDelayMs());
    }
  }

  // --------------------------------------------------------------------------
  // 轮询主体
  // --------------------------------------------------------------------------

  private async tick(): Promise<void> {
    if (!this.running || this.ticking) return;
    this.ticking = true;
    try {
      const targets = await this.resolveTargets();
      for (const target of targets) {
        if (!this.running) return;
        await this.refresh(target);
      }
    } finally {
      this.ticking = false;
    }
  }

  private async refresh(target: ConversationTarget): Promise<void> {
    const cursor = this.ensureCursor(target);
    const incomingParentId =
      target.parentConversationId !== undefined && target.parentConversationId.length > 0
        ? target.parentConversationId
        : undefined;
    const effectiveParentId = incomingParentId ?? cursor.parentConversationId;
    if (effectiveParentId !== undefined) {
      cursor.parser.setParentSessionId(effectiveParentId);
    }

    let info;
    try {
      info = await stat(cursor.transcriptPath);
    } catch {
      // transcript 尚未写入 / 已被删除：不崩溃，也不留无效游标。
      this.tracked.delete(cursor.conversationId);
      return;
    }

    if (cursor.lastMtimeMs < 0) {
      cursor.lastMtimeMs = info.mtimeMs;
      cursor.lastSize = info.size;
    } else if (info.mtimeMs !== cursor.lastMtimeMs || info.size !== cursor.lastSize) {
      cursor.lastMtimeMs = info.mtimeMs;
      cursor.lastSize = info.size;
      this.recordActivity();
    }

    const events: FactEvent[] = [];
    const warnings: string[] = [];
    let reset = false;

    const consumedEnd = cursor.byteOffset + cursor.remainder.length;
    if (!cursor.ready || info.size < consumedEnd) {
      const replayed = await this.replayFull(cursor, effectiveParentId, info.size);
      if (replayed === undefined) return;
      events.push(...replayed.events);
      warnings.push(...replayed.warnings);
      reset = true;
    } else if (info.size > consumedEnd) {
      const incremental = await this.readIncremental(cursor, info.size);
      events.push(...incremental.events);
      warnings.push(...incremental.warnings);
    }

    const detectedParentId = cursor.parser.detectedParentSessionId;
    const parentId = effectiveParentId ?? detectedParentId;

    // 权威状态同步：DB 的 isRunning 决定 running/idle，未配对工具决定 executing_tool。
    const targetCwd = this.effectiveCwd(cursor, target, parentId);
    if (targetCwd.length > 0) {
      cursor.cwd = targetCwd;
      cursor.parser.setKnownCwd(targetCwd);
    }

    const focus = cursor.parser.takePendingFocus();
    const pendingTools = cursor.parser.pendingTools;
    const askingUser = pendingTools.some((tool) => isUserQuestionTool(tool));
    // 即使上一轮轮询因 DB 先一步切 RUNNING 而短暂发过 thinking，一旦紧随其后的 transcript 确认为
    // KV-Cache 保活心跳（Reply with OK only.），立即回收到 idle，防止把已完工的历史轮次重新挂回思考中。
    const now = this.now();
    const suppressKeepalive =
      cursor.parser.pendingToolCount === 0 &&
      cursor.parser.isKeepaliveRecent(now);
    const staleRunningTranscript =
      target.isRunning === true &&
      cursor.parser.pendingToolCount === 0 &&
      Number.isFinite(info.mtimeMs) &&
      now - info.mtimeMs > STALE_RUNNING_TRANSCRIPT_MS;
    const effectiveRunning =
      suppressKeepalive || staleRunningTranscript ? false : target.isRunning;
    const desired: LifecycleState | undefined =
      targetCwd.length > 0 && effectiveRunning !== undefined
        ? effectiveRunning
          ? askingUser
            ? 'waiting_user'
            : cursor.parser.pendingToolCount > 0
              ? 'executing_tool'
              : cursor.parser.isCompacting
                ? 'compacting'
                : 'thinking'
          : 'idle'
        : undefined;
    // 仅在全量回放已空闲会话、或刚从 compacting 切回空闲时清理挂起压缩态；
    // 避免 `/compact` 刚写入 transcript 但 DB 晚一拍切 RUNNING 时被误清。
    if (desired === 'idle' && (reset || cursor.lastLifecycleState === 'compacting')) {
      cursor.parser.clearPendingCompaction();
    }

    // 一批最多只发 **一条** lifecycle，且它必定代表最后生效的状态：
    // 否则 update_focus 的 thinking 会把 executing_tool 盖掉，下游 liveState 就失真了。
    const focusDetail = focus === undefined ? undefined : `focus · ${focus.detail}`;
    const desiredChanged = desired !== undefined && desired !== cursor.lastLifecycleState;
    const lifecycleState: LifecycleState | undefined =
      desired ?? (focus === undefined ? undefined : 'thinking');
    // 只要本批有新事件（例如等待后台任务时的 PLANNER_RESPONSE），即使 desired 未变化也要补发权威
    // lifecycle，防止下游 LiveDaemon 把 DB `not_fully_idle = 1` 的在途子任务误覆写回 idle。
    if (lifecycleState !== undefined && (desiredChanged || focus !== undefined || events.length > 0)) {
      const detail =
        focusDetail ??
        (lifecycleState === 'waiting_user' && askingUser
          ? WAITING_ANSWER_DETAIL
          : lifecycleState === 'executing_tool' && pendingTools.length > 0
            ? pendingTools.join(', ')
            : lifecycleState === 'compacting'
              ? COMPACTING_DETAIL
              : lifecycleState === 'idle'
                ? 'AGY 空闲'
                : undefined);
      // 首次回放的 idle / 历史 focus / 同态补发用日志真实时间戳，避免把卡住的会话刷成「刚刚活跃」。
      const ts =
        desired === undefined && focus !== undefined
          ? focus.ts
          : (!desiredChanged || (lifecycleState === 'idle' && reset)) && cursor.parser.lastTimestamp > 0
            ? cursor.parser.lastTimestamp
            : this.now();
      events.push(cursor.parser.createLifecycleFact(lifecycleState, detail, ts));
      if (desired !== undefined) cursor.lastLifecycleState = desired;
    }

    if (targetCwd.length === 0) {
      // 无法确定工作目录：保留解析进度但不上报，等后续行里出现线索。
      return;
    }
    cursor.cwd = targetCwd;

    const parentAppeared =
      cursor.ready &&
      !reset &&
      parentId !== undefined &&
      cursor.parentConversationId !== parentId;

    const rawIncomingTitle =
      target.title !== undefined && target.title.trim().length > 0
        ? target.title.trim()
        : undefined;
    const incomingTitle = rawIncomingTitle ?? cursor.parser.detectedWorkerName;
    const title = incomingTitle ?? cursor.title;
    const titleAppeared =
      cursor.ready &&
      !reset &&
      parentId !== undefined &&
      incomingTitle !== undefined &&
      cursor.title !== incomingTitle;

    if (parentId !== undefined) {
      cursor.parentConversationId = parentId;
    }
    if (title !== undefined) {
      cursor.title = title;
    }

    const subagentType = parentId !== undefined ? title : undefined;

    if (reset) {
      const metaTs = cursor.parser.lastTimestamp > 0 ? cursor.parser.lastTimestamp : this.now();
      const meta = cursor.parser.buildSessionMeta(metaTs, targetCwd, parentId, subagentType);
      const head = events[0];
      if (head !== undefined && head.parentId === null) {
        // 让链首事实挂在 session_meta 下，保持 parentId 链连续。
        events[0] = { ...head, parentId: meta.id } as FactEvent;
      }
      events.unshift(meta);
    } else if (parentAppeared || titleAppeared) {
      const metaTs = cursor.parser.lastTimestamp > 0 ? cursor.parser.lastTimestamp : this.now();
      const meta = cursor.parser.buildSessionMeta(metaTs, targetCwd, parentId, subagentType);
      const head = events[0];
      if (head !== undefined && head.parentId === null) {
        events[0] = { ...head, parentId: meta.id } as FactEvent;
      }
      events.unshift(meta);
    }

    if (events.length === 0) return;
    this.emit({
      sessionId: cursor.conversationId,
      agentType: ANTIGRAVITY_AGENT_TYPE,
      cwd: targetCwd,
      sourcePath: cursor.transcriptPath,
      events,
      reset,
      warnings,
    });
  }

  private effectiveCwd(
    cursor: ConversationCursor,
    target: ConversationTarget,
    parentId?: string,
  ): string {
    const fromDb = target.cwd.length > 0 ? target.cwd : cursor.cwd;
    if (fromDb.length > 0) return fromDb;
    if (parentId !== undefined && parentId !== cursor.conversationId) {
      const parentCursor = this.tracked.get(parentId);
      if (parentCursor !== undefined && parentCursor.cwd.length > 0) {
        return parentCursor.cwd;
      }
    }
    const inferred = cursor.parser.knownCwd;
    if (inferred.length === 0) return '';
    return this.resolveGitRootCached(inferred);
  }

  private resolveGitRootCached(inferredCwd: string): string {
    const cached = this.gitRootCache.get(inferredCwd);
    if (cached !== undefined) return cached;

    const homeDir = path.resolve(os.homedir());
    let current = path.resolve(inferredCwd);
    let resolved = inferredCwd;

    for (;;) {
      if (current === homeDir) {
        break;
      }
      try {
        if (existsSync(path.join(current, '.git'))) {
          resolved = current;
          break;
        }
      } catch {
        break;
      }
      const parent = path.dirname(current);
      if (parent === current) {
        break;
      }
      current = parent;
    }

    if (this.gitRootCache.size >= MAX_GIT_ROOT_CACHE_SIZE) {
      const oldestKey = this.gitRootCache.keys().next().value;
      if (oldestKey !== undefined) this.gitRootCache.delete(oldestKey);
    }
    this.gitRootCache.set(inferredCwd, resolved);
    return resolved;
  }

  private ensureCursor(target: ConversationTarget): ConversationCursor {
    const existing = this.tracked.get(target.conversationId);
    if (existing !== undefined) {
      if (target.cwd.length > 0) existing.cwd = target.cwd;
      return existing;
    }
    const cursor = createCursor(target, this.parserOptions);
    this.tracked.set(target.conversationId, cursor);
    return cursor;
  }

  // --------------------------------------------------------------------------
  // 目标发现：DB 优先，brain/ 目录兜底
  // --------------------------------------------------------------------------

  private statSignaturePart(filePath: string): string {
    try {
      const info = statSync(filePath);
      return `${info.mtimeMs}:${info.size}`;
    } catch {
      return 'missing';
    }
  }

  private computeDbStatSignature(): string {
    const dbPart = this.statSignaturePart(this.dbPath);
    const walPart = this.statSignaturePart(`${this.dbPath}-wal`);
    if (dbPart === 'missing' && walPart === 'missing') {
      const brainPart = this.statSignaturePart(path.join(this.antigravityRoot, 'brain'));
      return `db:missing|wal:missing|brain:${brainPart}`;
    }
    return `db:${dbPart}|wal:${walPart}`;
  }

  private readConversationsDetailedWithStatGate(): AntigravityDbReadResult {
    const sig = this.computeDbStatSignature();
    if (sig === this.cachedDbSignature && this.cachedDbResult !== undefined) {
      return this.cachedDbResult;
    }
    const limit = this.maxActiveConversations * 4;
    if (this.usesDefaultDbReader) {
      const result = readAntigravityConversationsDetailed({
        dbPath: this.dbPath,
        limit,
      });
      if (result.status === 'error') {
        // 瞬态 SQLite 锁或读错误：不缓存签名以便下轮重试，并保留上次成功快照。
        return {
          status: 'error',
          metas: this.lastGoodDbMetas ?? [],
        };
      }
      if (result.status === 'ok') {
        this.lastGoodDbMetas = result.metas;
      }
      this.cachedDbSignature = sig;
      this.cachedDbResult = result;
      if (this.hasInitializedDbGate) {
        this.recordActivity();
      }
      this.hasInitializedDbGate = true;
      return result;
    }

    const metas = this.readConversations({
      dbPath: this.dbPath,
      limit,
    });
    const isDbMissing = sig.startsWith('db:missing|wal:missing|');
    const result: AntigravityDbReadResult = {
      status: isDbMissing && metas.length === 0 ? 'missing' : 'ok',
      metas,
    };
    if (result.status === 'ok') {
      this.lastGoodDbMetas = result.metas;
    }
    this.cachedDbSignature = sig;
    this.cachedDbResult = result;
    if (this.hasInitializedDbGate) {
      this.recordActivity();
    }
    this.hasInitializedDbGate = true;
    return result;
  }

  private async resolveTargets(): Promise<readonly ConversationTarget[]> {
    const now = this.now();
    const threshold = now - this.activeWindowMs;
    const dbResult = this.readConversationsDetailedWithStatGate();
    const metas = dbResult.metas;

    const metaById = new Map<string, AntigravityConversationMeta>();
    for (const meta of metas) {
      if (meta.conversationId.length > 0) {
        metaById.set(meta.conversationId, meta);
      }
    }

    const inWindowMetas: AntigravityConversationMeta[] = [];
    const outOfWindowIds: string[] = [];
    for (const meta of metas) {
      if (!this.isWithinWindow(meta, threshold)) {
        outOfWindowIds.push(meta.conversationId);
        continue;
      }
      inWindowMetas.push(meta);
    }

    // 所有正在运行的会话 100% 优先进入监听列表，防止子代理风暴把其他窗口主会话挤出上限。
    inWindowMetas.sort((left, right) => {
      const runningDelta = (left.isRunning ? 0 : 1) - (right.isRunning ? 0 : 1);
      if (runningDelta !== 0) return runningDelta;
      return right.lastModifiedAt - left.lastModifiedAt;
    });

    const targets: ConversationTarget[] = [];
    const seen = new Set<string>();

    for (const meta of inWindowMetas) {
      if (targets.length >= this.maxActiveConversations) break;
      if (seen.has(meta.conversationId)) continue;
      const target = this.targetFromMeta(meta);
      if (target === undefined) continue;
      seen.add(target.conversationId);
      targets.push(target);
    }

    // 沿已选会话的 parentConversationId 向上追溯（含窗口外/被上限挤掉的祖先），
    // 确保活跃子代理不会因为父会话暂时 idle 或较老而失去父会话变成孤立 Tab。
    for (let index = 0; index < targets.length; index += 1) {
      const current = targets[index];
      if (current === undefined) continue;
      const visited = new Set<string>([current.conversationId]);
      let parentId = current.parentConversationId;
      while (parentId !== undefined && parentId.length > 0 && !visited.has(parentId)) {
        visited.add(parentId);
        if (seen.has(parentId)) break;
        const parentMeta = metaById.get(parentId);
        if (parentMeta === undefined) break;
        const parentTarget = this.targetFromMeta(parentMeta);
        if (parentTarget === undefined) break;
        seen.add(parentTarget.conversationId);
        targets.push(parentTarget);
        parentId = parentTarget.parentConversationId;
      }
    }

    // 超窗口且未作为任何已选子会话祖先的历史会话，再清理游标避免长期运行无限增长。
    for (const conversationId of outOfWindowIds) {
      if (!seen.has(conversationId)) {
        this.tracked.delete(conversationId);
      }
    }

    if (targets.length > 0) return targets;
    if (dbResult.status === 'missing') {
      return this.discoverFromBrain(threshold);
    }
    return [];
  }

  private isWithinWindow(meta: AntigravityConversationMeta, threshold: number): boolean {
    if (meta.isRunning) return true;
    if (meta.lastModifiedAt <= 0) return true;
    return meta.lastModifiedAt >= threshold;
  }

  private targetFromMeta(meta: AntigravityConversationMeta): ConversationTarget | undefined {
    if (meta.conversationId.length === 0) return undefined;
    const rawTitle = meta.title.trim();
    const rawAgentName = meta.agentName?.trim() ?? '';
    const title = rawTitle.length > 0 ? rawTitle : rawAgentName;
    return {
      conversationId: meta.conversationId,
      transcriptPath: this.transcriptPathOf(meta.conversationId),
      cwd: meta.cwd,
      isRunning: meta.isRunning,
      ...(meta.parentConversationId === undefined ? {} : { parentConversationId: meta.parentConversationId }),
      ...(title.length === 0 ? {} : { title }),
    };
  }

  /** DB 不可用时的兜底：直接扫 brain/<convId>/.system_generated/logs/transcript.jsonl。 */
  private async discoverFromBrain(threshold: number): Promise<readonly ConversationTarget[]> {
    const brainRoot = path.join(this.antigravityRoot, 'brain');
    let entries;
    try {
      entries = await readdir(brainRoot, { withFileTypes: true });
    } catch {
      return [];
    }

    const found: { conversationId: string; transcriptPath: string; modifiedAt: number }[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const transcriptPath = this.transcriptPathOf(entry.name);
      try {
        const info = await stat(transcriptPath);
        if (info.mtimeMs >= threshold) {
          found.push({ conversationId: entry.name, transcriptPath, modifiedAt: info.mtimeMs });
        }
      } catch {
        // 该会话没有 transcript：跳过。
      }
    }
    found.sort((left, right) => right.modifiedAt - left.modifiedAt);

    return found.slice(0, this.maxActiveConversations).map((candidate) => ({
      conversationId: candidate.conversationId,
      transcriptPath: candidate.transcriptPath,
      // 兜底路径没有 DB 元信息：cwd 交给 transcript 自行推断，状态未知。
      cwd: '',
    }));
  }

  private transcriptPathOf(conversationId: string): string {
    return path.join(this.antigravityRoot, 'brain', conversationId, ...TRANSCRIPT_SEGMENTS);
  }

  // --------------------------------------------------------------------------
  // 全量重放（首开 / 文件被截断）：reset = true
  // --------------------------------------------------------------------------

  private async replayFull(
    cursor: ConversationCursor,
    effectiveParentId?: string,
    knownFileSize?: number,
  ): Promise<{ events: FactEvent[]; warnings: string[] } | undefined> {
    const replayParser = cursor.ready
      ? createParserForCursor(
          cursor.conversationId,
          cursor.cwd,
          effectiveParentId ?? cursor.parentConversationId,
          this.parserOptions,
        )
      : cursor.parser;

    const events: FactEvent[] = [];
    const warnings: string[] = [];
    const truncatedCandidates: TruncatedLineCandidate[] = [];
    let batchLines: string[] = [];
    let batchChars = 0;
    let lineCount = 0;

    let fileSize = knownFileSize;
    if (fileSize === undefined) {
      try {
        fileSize = (await stat(cursor.transcriptPath)).size;
      } catch {
        this.tracked.delete(cursor.conversationId);
        return undefined;
      }
    }
    const startOffset = await resolveTailStartOffset(
      cursor.transcriptPath,
      fileSize,
      this.maxFullTranscriptBytes,
      this.tailWindowBytes,
    );

    const flushBatch = (targetParser: AntigravityTranscriptParser): void => {
      if (batchLines.length === 0) return;
      const parsed = targetParser.feed(batchLines.join('\n'));
      for (const ev of parsed.events) events.push(ev);
      for (const w of parsed.warnings) warnings.push(w);
      batchLines = [];
      batchChars = 0;
    };

    let readResult;
    try {
      readResult = await readFileLinesChunked(
        cursor.transcriptPath,
        (line) => {
          lineCount += 1;
          const candidate = extractTruncatedToolCallCandidate(line, lineCount - 1, lineCount);
          if (candidate !== undefined && (startOffset === 0 || candidate.stepIndex !== undefined)) {
            if (truncatedCandidates.length === 0) {
              // 发现截断工具调用：放弃半途直喂结果，扫描全部候选行后从 transcript_full.jsonl 流式补齐。
              batchLines = [];
              batchChars = 0;
              events.length = 0;
              warnings.length = 0;
            }
            truncatedCandidates.push(candidate);
            return;
          }
          if (truncatedCandidates.length > 0) {
            return;
          }
          batchLines.push(line);
          batchChars += line.length;
          if (batchChars >= 128 * 1024) {
            flushBatch(replayParser);
          }
        },
        startOffset > 0 ? { startOffset } : undefined,
      );
    } catch {
      this.tracked.delete(cursor.conversationId);
      return undefined;
    }

    const wasReady = cursor.ready;
    cursor.byteOffset = readResult.nextOffset;
    cursor.remainder = readResult.remainderBytes;
    cursor.lineCount = 0;
    cursor.ready = true;
    if (wasReady) {
      cursor.lastLifecycleState = undefined;
    }

    if (readResult.bytesRead === 0) {
      if (wasReady) {
        cursor.parser = replayParser;
      }
      return { events: [], warnings: [] };
    }

    cursor.lineCount = lineCount;

    if (truncatedCandidates.length === 0) {
      flushBatch(replayParser);
      cursor.parser = replayParser;
      return { events, warnings };
    }

    const hydratedByLineNumber = await fetchHydratedLinesByLineNumber(
      cursor.transcriptPath,
      truncatedCandidates,
      this.maxFullTranscriptBytes,
    );
    const hydratedParser = createParserForCursor(
      cursor.conversationId,
      cursor.cwd,
      effectiveParentId ?? cursor.parentConversationId,
      this.parserOptions,
    );
    events.length = 0;
    warnings.length = 0;
    batchLines = [];
    batchChars = 0;
    let pass2LineNo = 0;
    try {
      await readFileLinesChunked(
        cursor.transcriptPath,
        (line) => {
          pass2LineNo += 1;
          const effectiveLine = hydratedByLineNumber.get(pass2LineNo) ?? line;
          batchLines.push(effectiveLine);
          batchChars += effectiveLine.length;
          if (batchChars >= 128 * 1024) {
            flushBatch(hydratedParser);
          }
        },
        startOffset > 0 ? { startOffset } : undefined,
      );
    } catch {
      this.tracked.delete(cursor.conversationId);
      return undefined;
    }
    flushBatch(hydratedParser);
    cursor.parser = hydratedParser;
    return { events, warnings };
  }

  // --------------------------------------------------------------------------
  // 增量尾随
  // --------------------------------------------------------------------------

  private async readIncremental(
    cursor: ConversationCursor,
    size: number,
  ): Promise<{ events: FactEvent[]; warnings: string[] }> {
    const consumedEnd = cursor.byteOffset + cursor.remainder.length;
    if (size <= consumedEnd) return { events: [], warnings: [] };

    const start = consumedEnd;
    const length = size - start;
    const chunk = Buffer.allocUnsafe(length);
    let bytesRead = 0;
    try {
      const handle = await open(cursor.transcriptPath, 'r');
      try {
        bytesRead = (await handle.read(chunk, 0, length, start)).bytesRead;
      } finally {
        await handle.close().catch(() => undefined);
      }
    } catch {
      return { events: [], warnings: [] };
    }
    if (bytesRead <= 0) return { events: [], warnings: [] };

    const merged = Buffer.concat([cursor.remainder, chunk.subarray(0, bytesRead)]);
    const lastNewline = merged.lastIndexOf(NEWLINE);
    if (lastNewline < 0) {
      cursor.remainder = Buffer.from(merged);
      return { events: [], warnings: [] };
    }

    const completeEnd = lastNewline + 1;
    const completeText = merged.subarray(0, completeEnd).toString('utf8');
    cursor.remainder = Buffer.from(merged.subarray(completeEnd));
    cursor.byteOffset += completeEnd;
    const startLineNumber = cursor.lineCount + 1;
    cursor.lineCount += countNewlines(completeText);

    const hydratedText = await hydrateTruncatedToolCallLines(
      cursor.transcriptPath,
      completeText,
      startLineNumber,
    );
    const parsed = cursor.parser.feed(hydratedText);
    return { events: [...parsed.events], warnings: [...parsed.warnings] };
  }

  // --------------------------------------------------------------------------
  // 发射
  // --------------------------------------------------------------------------

  private emit(batch: LiveFactsBatch): void {
    const onBatch = this.onBatch;
    if (!this.running || onBatch === undefined) return;
    this.recordActivity();
    try {
      onBatch(batch);
    } catch {
      // 消费者异常不能中断尾随循环。
    }
  }
}
