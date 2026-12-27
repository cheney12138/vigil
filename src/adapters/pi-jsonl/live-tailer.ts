// ============================================================================
// Pi JSONL 实时增量尾随监听适配器（LiveIngestionPort 的 Pi 实现）
//
// 设计要点：
// 1. 增量字节偏移尾随：每个文件只维护 byteOffset + 半行缓冲（Buffer，避免
//    多字节字符被分片切断），绝不每次全量重读。首开 / 截断 / 分支回跳时才做
//    一次全量 parsePiSessionJsonl（保证树形 active branch 100% 准确）。
// 2. 单行增量解析复用 parser.ts 的确定性抽取逻辑（不复制事实构造逻辑）：
//    新行被包进「合成 session 头 + 父节点占位行」的迷你文件里解析，随后把
//    第一条事实的 parentId 接回上一批的尾部事实，形成连续 FactEvent 链。
// 3. 安全降级重放：stat.size < byteOffset（截断/重写）、追加行 type 为
//    branch_summary、或 parentId 回跳到非最新叶子（Pi `/tree` 切分支）时，
//    自动全量重放并以 reset: true 发射，让下游整段重投影。
// 4. 轮询（setInterval）而非 fs.watch：跨平台稳定、零漏事件，stop() 时彻底
//    clearInterval 不泄漏句柄；所有读取失败 / 文件被删都优雅忽略不崩溃。
// ============================================================================

import { open, readdir, readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { ActionCategory, FactEvent } from '../../domain/types.js';
import type { LiveFactsBatch, LiveIngestionPort } from '../../ports/live.js';
import { readFileLinesChunked } from '../shared/chunked-file-reader.js';
import { parsePiSessionJsonl } from './parser.js';
import type { PiParserOptions } from './parser.js';
import { isIgnoredPiSessionDirName, isIgnoredPiSessionFileName } from './session-discovery.js';

const PI_AGENT_TYPE = 'pi';
const DEFAULT_POLL_INTERVAL_MS = 800;
const DEFAULT_IDLE_BACKOFF_START_MS = 5 * 60 * 1000;
const BACKOFF_STEP_1_MS = 3_000;
const BACKOFF_STEP_2_MS = 10_000;
const DEFAULT_MAX_ACTIVE_FILES = 16;
const DEFAULT_ACTIVE_WINDOW_MS = 12 * 60 * 60 * 1000;
const EVICTION_QUIET_MS = 60_000;
const DISCOVERY_THROTTLE_MAX_MS = 4_000;
const MAX_WALK_DEPTH = 3;
const MAX_SEEN_ENTRY_IDS = 4096;
const MAX_CALL_INDEX_SIZE = 1024;
const DEFAULT_MAX_FULL_REPLAY_BYTES = 4 * 1024 * 1024;
const DEFAULT_TAIL_WINDOW_BYTES = 2 * 1024 * 1024;
const HEADER_SNIFF_BYTES = 16 * 1024;
const NEWLINE = 0x0a;

export interface PiLiveTailerOptions {
  /** 会话根目录，默认同时扫描 `~/.pi/agent/sessions` 与 `~/.multica/pi-sessions`。 */
  readonly sessionsRoot?: string;
  /** 可选：显式指定多个会话根目录（覆盖默认双目录列表）。 */
  readonly sessionsRoots?: readonly string[];
  /** 轮询间隔（毫秒），默认 800。 */
  readonly pollIntervalMs?: number;
  /** 空闲退避起始阈值（毫秒），默认 5 分钟。 */
  readonly idleBackoffStartMs?: number;
  readonly now?: () => number;
  /** 同时跟踪的活跃会话文件上限（不含 watchFile 显式接入），默认 16。 */
  readonly maxActiveFiles?: number;
  /** 只跟踪最近该窗口内修改过的会话文件，默认 2 小时。 */
  readonly activeWindowMs?: number;
  readonly classifyAction?: (tool: string, args?: Record<string, unknown>) => ActionCategory;
  readonly normalizeErrorFingerprint?: (text: string) => string;
  /** 可选：自定义 Pi `models.json` 路径，默认 `~/.pi/agent/models.json`。 */
  readonly modelsJsonPath?: string;
  /** 单文件超过该字节上限时改为「首行头 + 尾窗」回放，避免数十 MB 历史日志撑爆堆内存（默认 4 MB）。 */
  readonly maxFullReplayBytes?: number;
  /** 触发尾窗回放时只读取文件末尾的字节数（默认 2 MB）。 */
  readonly tailWindowBytes?: number;
}

// ============================================================================
// 单文件尾随游标
// ============================================================================

interface FileCursor {
  readonly filePath: string;
  sessionId: string;
  cwd: string;
  /**
   * 已消费到的绝对字节偏移：即 remainder 第一个字节在文件中的位置。
   * 因此「已读取到的文件末尾」= byteOffset + remainder.length。
   */
  byteOffset: number;
  /** 尚未以 `\n` 结尾的半行原始字节（Buffer：不会切断多字节字符）。 */
  remainder: Buffer;
  /** 文件里物理最后一条 entry 的 id（新追加行的 parentId 应指向它）。 */
  lastEntryId: string | null;
  /** 已发射的尾部事实 id，用于把新增事实接成连续链。 */
  previousFactId: string | null;
  seenEntryIds: Set<string>;
  /** 尚未收到 toolResult 的 toolCall（callId → tool）。 */
  callIndex: Map<string, string>;
  lastTs: number;
  lastMtimeMs: number;
  lastSize: number;
  /** 是否已完成过至少一次全量解析。 */
  ready: boolean;
}

function createCursor(filePath: string): FileCursor {
  return {
    filePath,
    sessionId: '',
    cwd: '',
    byteOffset: 0,
    remainder: Buffer.alloc(0),
    lastEntryId: null,
    previousFactId: null,
    seenEntryIds: new Set<string>(),
    callIndex: new Map<string, string>(),
    lastTs: 0,
    lastMtimeMs: -1,
    lastSize: -1,
    ready: false,
  };
}

// ============================================================================
// 宽松 JSON 访问器
// ============================================================================

type JsonObject = Record<string, unknown>;

function asObject(value: unknown): JsonObject | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  return value as JsonObject;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function tryParseObject(line: string): JsonObject | undefined {
  try {
    return asObject(JSON.parse(line) as unknown);
  } catch {
    return undefined;
  }
}

interface PiModelContextWindowIndex {
  readonly exact: Map<string, number>;
  readonly bareByProvider: Map<string, number>;
  readonly bareGlobal: Map<string, number>;
}

function emptyPiModelContextWindowIndex(): PiModelContextWindowIndex {
  return {
    exact: new Map<string, number>(),
    bareByProvider: new Map<string, number>(),
    bareGlobal: new Map<string, number>(),
  };
}

function extractBareModelId(normalizedModelId: string): string | undefined {
  const slashIdx = normalizedModelId.lastIndexOf('/');
  if (slashIdx < 0 || slashIdx >= normalizedModelId.length - 1) return undefined;
  const bare = normalizedModelId.slice(slashIdx + 1).trim();
  return bare.length > 0 ? bare : undefined;
}

/** 从 Pi `models.json` 提取 provider/model -> contextWindow 映射（严禁读取、存储或输出 apiKey）。 */
function extractPiModelContextWindows(parsed: unknown): PiModelContextWindowIndex {
  const index = emptyPiModelContextWindowIndex();
  const root = asObject(parsed);
  const providers = asObject(root?.['providers']);
  if (providers === undefined) return index;

  for (const [providerName, providerVal] of Object.entries(providers)) {
    const providerObj = asObject(providerVal);
    if (providerObj === undefined || !Array.isArray(providerObj['models'])) continue;
    const normalizedProvider = providerName.trim().toLowerCase();
    for (const modelVal of providerObj['models'] as readonly unknown[]) {
      const modelObj = asObject(modelVal);
      if (modelObj === undefined) continue;
      const modelId = asString(modelObj['id'])?.trim();
      if (modelId === undefined || modelId.length === 0) continue;
      const rawWindow = modelObj['contextWindow'];
      if (typeof rawWindow !== 'number' || !Number.isFinite(rawWindow) || rawWindow <= 0) continue;
      const contextWindow = Math.round(rawWindow);
      if (contextWindow <= 0) continue;
      const normalizedId = modelId.toLowerCase();
      if (normalizedProvider.length > 0) {
        index.exact.set(`${normalizedProvider}/${normalizedId}`, contextWindow);
      }
      index.exact.set(normalizedId, contextWindow);

      const bareId = extractBareModelId(normalizedId) ?? normalizedId;
      if (normalizedProvider.length > 0) {
        const providerBareKey = `${normalizedProvider}/${bareId}`;
        const existingProviderBare = index.bareByProvider.get(providerBareKey);
        if (existingProviderBare === undefined || contextWindow > existingProviderBare) {
          index.bareByProvider.set(providerBareKey, contextWindow);
        }
      }
      const existingBare = index.bareGlobal.get(bareId);
      if (existingBare === undefined || contextWindow > existingBare) {
        index.bareGlobal.set(bareId, contextWindow);
      }
    }
  }
  return index;
}

/** 增量单行解析产生的树形告警（占位父行造成）对下游无意义，过滤掉。 */
function isTreeNoise(warning: string): boolean {
  return (
    warning.includes('active branch') ||
    warning.includes('已过滤') ||
    warning.includes('session 头行')
  );
}

function reattachParent(fact: FactEvent, parentId: string | null): FactEvent {
  return { ...fact, parentId };
}

function withKnownTool(fact: FactEvent, tool: string): FactEvent {
  return fact.kind === 'action_finished' ? { ...fact, tool } : fact;
}

function addSeenEntryId(seen: Set<string>, id: string): void {
  if (seen.has(id)) return;
  seen.add(id);
  if (seen.size > MAX_SEEN_ENTRY_IDS) {
    const oldest = seen.values().next().value;
    if (oldest !== undefined) seen.delete(oldest);
  }
}

function setCallIndexEntry(index: Map<string, string>, callId: string, tool: string): void {
  if (index.has(callId)) {
    index.delete(callId);
  }
  index.set(callId, tool);
  if (index.size > MAX_CALL_INDEX_SIZE) {
    const oldest = index.keys().next().value;
    if (oldest !== undefined) index.delete(oldest);
  }
}

function updateCallIndex(index: Map<string, string>, facts: readonly FactEvent[]): void {
  for (const fact of facts) {
    if (fact.kind === 'action_started') setCallIndexEntry(index, fact.callId, fact.tool);
    else if (fact.kind === 'action_finished') index.delete(fact.callId);
  }
}

/**
 * 把单条追加行包进迷你文件解析：合成 session 头（丢弃其 session_meta）+ 父节点占位行
 * （`custom` 类型不产生任何事实，只用于让 active branch 回溯不报断链）。
 */
function buildIsolatedContent(
  cursor: FileCursor,
  parentId: string | null | undefined,
  line: string,
): string {
  const rows: string[] = [
    JSON.stringify({
      type: 'session',
      version: 3,
      id: cursor.sessionId.length > 0 ? cursor.sessionId : 'unknown-session',
      cwd: cursor.cwd,
      timestamp: cursor.lastTs,
    }),
  ];
  if (
    typeof parentId === 'string' &&
    cursor.lastEntryId !== null &&
    parentId === cursor.lastEntryId
  ) {
    rows.push(
      JSON.stringify({
        type: 'custom',
        id: parentId,
        parentId: null,
        timestamp: cursor.lastTs,
      }),
    );
  }
  rows.push(line);
  return `${rows.join('\n')}\n`;
}

// ============================================================================
// 适配器
// ============================================================================

export class PiLiveTailer implements LiveIngestionPort {
  private readonly sessionsRoots: readonly string[];
  private readonly pollIntervalMs: number;
  private readonly idleBackoffStartMs: number;
  private readonly now: () => number;
  private readonly maxActiveFiles: number;
  private readonly activeWindowMs: number;
  private readonly modelsJsonPath: string;
  private readonly maxFullReplayBytes: number;
  private readonly tailWindowBytes: number;
  private readonly parserOptions: PiParserOptions;

  private readonly tracked = new Map<string, FileCursor>();
  private readonly explicitlyWatched = new Set<string>();
  private readonly pendingWatch = new Set<string>();

  private modelsJsonMtimeMs: number | null = null;
  private modelContextWindows: PiModelContextWindowIndex = emptyPiModelContextWindowIndex();

  private onBatch: ((batch: LiveFactsBatch) => void) | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private currentScheduledDelayMs = 0;
  private lastActivityAtMs = 0;
  private lastDiscoveryAtMs = 0;
  private pendingWake = false;
  private ticking = false;
  private running = false;

  constructor(options?: PiLiveTailerOptions) {
    if (options?.sessionsRoot !== undefined) {
      this.sessionsRoots = [options.sessionsRoot];
    } else if (options?.sessionsRoots !== undefined && options.sessionsRoots.length > 0) {
      this.sessionsRoots = [...options.sessionsRoots];
    } else {
      this.sessionsRoots = [
        path.join(os.homedir(), '.pi', 'agent', 'sessions'),
        path.join(os.homedir(), '.multica', 'pi-sessions'),
      ];
    }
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
    this.now = options?.now ?? (() => Date.now());
    this.maxActiveFiles =
      options?.maxActiveFiles !== undefined && options.maxActiveFiles > 0
        ? Math.floor(options.maxActiveFiles)
        : DEFAULT_MAX_ACTIVE_FILES;
    this.activeWindowMs =
      options?.activeWindowMs !== undefined && options.activeWindowMs > 0
        ? Math.floor(options.activeWindowMs)
        : DEFAULT_ACTIVE_WINDOW_MS;
    this.modelsJsonPath =
      options?.modelsJsonPath !== undefined && options.modelsJsonPath.trim().length > 0
        ? path.resolve(options.modelsJsonPath)
        : path.join(os.homedir(), '.pi', 'agent', 'models.json');
    this.maxFullReplayBytes =
      options?.maxFullReplayBytes !== undefined &&
      Number.isFinite(options.maxFullReplayBytes) &&
      options.maxFullReplayBytes > 0
        ? Math.floor(options.maxFullReplayBytes)
        : DEFAULT_MAX_FULL_REPLAY_BYTES;
    const rawTailWindow =
      options?.tailWindowBytes !== undefined &&
      Number.isFinite(options.tailWindowBytes) &&
      options.tailWindowBytes > 0
        ? Math.floor(options.tailWindowBytes)
        : DEFAULT_TAIL_WINDOW_BYTES;
    this.tailWindowBytes = Math.min(rawTailWindow, this.maxFullReplayBytes);
    this.parserOptions = {
      ...(options?.classifyAction !== undefined ? { classifyAction: options.classifyAction } : {}),
      ...(options?.normalizeErrorFingerprint !== undefined
        ? { normalizeErrorFingerprint: options.normalizeErrorFingerprint }
        : {}),
      resolveModelContextWindow: (model, provider) =>
        this.resolveModelContextWindow(model, provider),
    };
  }

  private resolveModelContextWindow(model: string, provider?: string): number | undefined {
    const normalizedModel = model.trim().toLowerCase();
    if (normalizedModel.length === 0) return undefined;
    const normalizedProvider = provider?.trim().toLowerCase();
    const { exact, bareByProvider, bareGlobal } = this.modelContextWindows;

    if (normalizedProvider !== undefined && normalizedProvider.length > 0) {
      const scoped = exact.get(`${normalizedProvider}/${normalizedModel}`);
      if (scoped !== undefined) return scoped;
    }
    const direct = exact.get(normalizedModel);
    if (direct !== undefined) return direct;

    // 剥离扩展/代理路由前缀（如 `catpaw-cli/deepseek-v4.1-flash` -> `deepseek-v4.1-flash`），
    // 优先匹配同 provider 下裸名，再回退到 models.json 中全局已知裸名。
    const bareModel = extractBareModelId(normalizedModel);
    if (bareModel !== undefined) {
      if (normalizedProvider !== undefined && normalizedProvider.length > 0) {
        const providerBare = bareByProvider.get(`${normalizedProvider}/${bareModel}`);
        if (providerBare !== undefined) return providerBare;
      }
      const exactBare = exact.get(bareModel);
      if (exactBare !== undefined) return exactBare;
      return bareGlobal.get(bareModel);
    }
    return undefined;
  }

  private async refreshModelContextWindows(): Promise<void> {
    let info;
    try {
      info = await stat(this.modelsJsonPath);
    } catch {
      this.modelsJsonMtimeMs = null;
      if (this.modelContextWindows.exact.size > 0) {
        this.modelContextWindows = emptyPiModelContextWindowIndex();
      }
      return;
    }
    if (this.modelsJsonMtimeMs === info.mtimeMs) return;
    this.modelsJsonMtimeMs = info.mtimeMs;

    let rawText: string;
    try {
      rawText = await readFile(this.modelsJsonPath, 'utf8');
    } catch {
      this.modelContextWindows = emptyPiModelContextWindowIndex();
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText) as unknown;
    } catch {
      this.modelContextWindows = emptyPiModelContextWindowIndex();
      return;
    }

    this.modelContextWindows = extractPiModelContextWindows(parsed);
  }

  // --------------------------------------------------------------------------
  // LiveIngestionPort
  // --------------------------------------------------------------------------

  async start(onBatch: (batch: LiveFactsBatch) => void): Promise<void> {
    if (this.running) return;
    this.onBatch = onBatch;
    this.running = true;
    this.lastActivityAtMs = this.now();
    this.lastDiscoveryAtMs = 0;
    this.pendingWake = false;

    await this.refreshModelContextWindows();
    await this.loadExplicitFiles(this.pendingWatch);
    this.pendingWatch.clear();
    await this.discoverNewFiles();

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
    this.explicitlyWatched.clear();
    this.pendingWatch.clear();
    this.modelsJsonMtimeMs = null;
    this.modelContextWindows = emptyPiModelContextWindowIndex();
    this.lastDiscoveryAtMs = 0;
  }

  wake(): void {
    this.recordActivity();
    this.lastDiscoveryAtMs = 0;
    if (!this.running) return;
    if (this.ticking) {
      this.pendingWake = true;
      return;
    }
    this.scheduleNextTick(0);
  }

  /**
   * 外部显式接入（如收到 Pi beacon 的 sessionPath）：立即纳入监控并读取一次。
   * 显式接入不受 maxActiveFiles 上限约束——用户意图优先于自动发现。
   */
  async watchFile(filePath: string): Promise<void> {
    const resolved = path.resolve(filePath);
    this.recordActivity();
    this.explicitlyWatched.add(resolved);
    if (!this.running) {
      this.pendingWatch.add(resolved);
      return;
    }
    await this.refreshModelContextWindows();
    const existing = this.tracked.get(resolved);
    if (existing !== undefined) {
      await this.refresh(existing);
    } else {
      const cursor = createCursor(resolved);
      this.tracked.set(resolved, cursor);
      await this.replayFull(cursor);
    }
    if (this.running) {
      if (this.ticking) {
        this.pendingWake = true;
      } else if (this.currentScheduledDelayMs > this.pollIntervalMs) {
        this.scheduleNextTick(0);
      }
    }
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
  // 轮询
  // --------------------------------------------------------------------------

  private async tick(): Promise<void> {
    if (!this.running || this.ticking) return;
    this.ticking = true;
    try {
      await this.refreshModelContextWindows();
      for (const cursor of [...this.tracked.values()]) {
        if (!this.running) return;
        await this.refresh(cursor);
      }
      if (!this.running) return;
      const now = this.now();
      const discoveryIntervalMs = Math.min(DISCOVERY_THROTTLE_MAX_MS, this.pollIntervalMs * 5);
      if (
        this.tracked.size === 0 ||
        this.lastDiscoveryAtMs === 0 ||
        now < this.lastDiscoveryAtMs ||
        now - this.lastDiscoveryAtMs >= discoveryIntervalMs
      ) {
        await this.discoverNewFiles();
      }
    } finally {
      this.ticking = false;
    }
  }

  private async refresh(cursor: FileCursor): Promise<void> {
    let info;
    try {
      info = await stat(cursor.filePath);
    } catch {
      // 文件被删除 / 不可读：优雅退出跟踪，不崩溃。
      this.tracked.delete(cursor.filePath);
      this.explicitlyWatched.delete(cursor.filePath);
      return;
    }

    if (cursor.lastMtimeMs < 0 || cursor.lastSize < 0) {
      cursor.lastMtimeMs = info.mtimeMs;
      cursor.lastSize = info.size;
    } else if (info.mtimeMs !== cursor.lastMtimeMs || info.size !== cursor.lastSize) {
      cursor.lastMtimeMs = info.mtimeMs;
      cursor.lastSize = info.size;
      this.recordActivity();
    }

    if (!cursor.ready || info.size < cursor.byteOffset + cursor.remainder.length) {
      // 首次解析未成功，或文件被截断 / 重写（已读区域越界）：全量重放。
      await this.replayFull(cursor);
      return;
    }
    if (info.size === cursor.byteOffset + cursor.remainder.length) return;
    await this.readIncremental(cursor);
  }

  // --------------------------------------------------------------------------
  // 文件发现
  // --------------------------------------------------------------------------

  private async scanActiveFiles(
    now: number,
  ): Promise<readonly { readonly filePath: string; readonly modifiedAt: number }[]> {
    const threshold = now - this.activeWindowMs;
    const found: { filePath: string; modifiedAt: number }[] = [];

    const walk = async (dir: string, depth: number): Promise<void> => {
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (!isIgnoredPiSessionDirName(entry.name) && depth < MAX_WALK_DEPTH) {
            await walk(fullPath, depth + 1);
          }
          continue;
        }
        if (!entry.isFile() || isIgnoredPiSessionFileName(entry.name)) continue;
        try {
          const info = await stat(fullPath);
          if (info.mtimeMs >= threshold) found.push({ filePath: fullPath, modifiedAt: info.mtimeMs });
        } catch {
          // 并发删除等：跳过单个文件。
        }
      }
    };

    for (const root of this.sessionsRoots) {
      await walk(root, 0);
    }
    found.sort((left, right) => right.modifiedAt - left.modifiedAt);
    return found;
  }

  private async discoverNewFiles(): Promise<void> {
    const now = this.now();
    this.lastDiscoveryAtMs = now;
    const candidates = await this.scanActiveFiles(now);
    const topCandidatePaths = new Set(
      candidates.slice(0, this.maxActiveFiles).map((item) => path.resolve(item.filePath)),
    );

    for (const [trackedPath, cursor] of [...this.tracked.entries()]) {
      if (
        cursor.lastMtimeMs > 0 &&
        now - cursor.lastMtimeMs > this.activeWindowMs &&
        !topCandidatePaths.has(trackedPath)
      ) {
        this.tracked.delete(trackedPath);
        this.explicitlyWatched.delete(trackedPath);
      }
    }

    for (const candidate of candidates) {
      if (!this.running) return;
      const resolved = path.resolve(candidate.filePath);
      if (this.tracked.has(resolved)) continue;
      if (this.tracked.size >= this.maxActiveFiles) {
        let victimPath: string | undefined;
        let victimMtime = Number.POSITIVE_INFINITY;
        for (const [trackedPath, cursor] of this.tracked) {
          if (this.explicitlyWatched.has(trackedPath)) continue;
          if (
            cursor.lastMtimeMs > 0 &&
            now - cursor.lastMtimeMs >= EVICTION_QUIET_MS &&
            cursor.lastMtimeMs < candidate.modifiedAt &&
            cursor.lastMtimeMs < victimMtime
          ) {
            victimMtime = cursor.lastMtimeMs;
            victimPath = trackedPath;
          }
        }
        if (victimPath === undefined) continue;
        this.tracked.delete(victimPath);
      }
      this.recordActivity();
      const cursor = createCursor(resolved);
      this.tracked.set(resolved, cursor);
      await this.replayFull(cursor);
      if (this.tracked.get(resolved) === cursor && cursor.lastMtimeMs < 0) {
        cursor.lastMtimeMs = candidate.modifiedAt;
      }
    }
  }

  private async loadExplicitFiles(paths: Iterable<string>): Promise<void> {
    for (const filePath of paths) {
      if (!this.running) return;
      const resolved = path.resolve(filePath);
      this.explicitlyWatched.add(resolved);
      if (this.tracked.has(resolved)) continue;
      const cursor = createCursor(resolved);
      this.tracked.set(resolved, cursor);
      await this.replayFull(cursor);
    }
  }

  /** 读取超大 Pi JSONL 的头部前 16 KB，提取 session 元数据头行（绝不读整文件）。 */
  private async readHeaderLine(filePath: string): Promise<string | undefined> {
    let handle;
    try {
      handle = await open(filePath, 'r');
      const buf = Buffer.allocUnsafe(HEADER_SNIFF_BYTES);
      const { bytesRead } = await handle.read(buf, 0, HEADER_SNIFF_BYTES, 0);
      if (bytesRead <= 0) return undefined;
      const text = buf.subarray(0, bytesRead).toString('utf8');
      for (const rawLine of text.split('\n')) {
        const trimmed = rawLine.trim();
        if (trimmed.length === 0) continue;
        const obj = tryParseObject(trimmed);
        if (obj && asString(obj['type']) === 'session') {
          return trimmed;
        }
        // 首行就是普通条目说明文件无 session 头，不必再扫。
        break;
      }
      return undefined;
    } catch {
      return undefined;
    } finally {
      if (handle !== undefined) {
        await handle.close().catch(() => undefined);
      }
    }
  }

  // --------------------------------------------------------------------------
  // 全量重放（首开 / 截断 / 分支回跳）：reset = true
  // 超大文件（> maxFullReplayBytes）自动切换「首行头 + 尾窗」回放，避免数十 MB 日志撑爆堆内存。
  // --------------------------------------------------------------------------

  private async replayFull(cursor: FileCursor): Promise<void> {
    let fileSize = 0;
    try {
      fileSize = (await stat(cursor.filePath)).size;
    } catch {
      this.tracked.delete(cursor.filePath);
      this.explicitlyWatched.delete(cursor.filePath);
      return;
    }

    const useTailWindow = fileSize > this.maxFullReplayBytes;
    const startOffset = useTailWindow ? Math.max(0, fileSize - this.tailWindowBytes) : 0;
    const headerLine = useTailWindow ? await this.readHeaderLine(cursor.filePath) : undefined;

    const lines: string[] = [];
    if (headerLine !== undefined) {
      lines.push(headerLine);
    }
    const seenIds = new Set<string>();
    let lastEntryId: string | null = null;
    let droppedLeadingPartialLine = false;

    let readResult;
    try {
      readResult = await readFileLinesChunked(
        cursor.filePath,
        (line) => {
          // 尾窗起点可能落在某行中间：丢弃首条截断半行以对齐完整 JSONL 边界。
          if (startOffset > 0 && !droppedLeadingPartialLine) {
            droppedLeadingPartialLine = true;
            return;
          }
          // 用拷贝脱离 256 KB 分块母串，防止 V8 SlicedString 钉死整块缓冲。
          const detached = line.length > 0 ? Buffer.from(line, 'utf8').toString('utf8') : '';
          lines.push(detached);
          const trimmed = detached.trim();
          if (trimmed.length === 0) return;
          const obj = tryParseObject(trimmed);
          if (!obj) return;
          const type = asString(obj['type']);
          if (type === undefined || type === 'session') return;
          const id = asString(obj['id']);
          if (id === undefined || id.length === 0) return;
          addSeenEntryId(seenIds, id);
          lastEntryId = id;
        },
        startOffset > 0 ? { startOffset } : undefined,
      );
    } catch {
      this.tracked.delete(cursor.filePath);
      this.explicitlyWatched.delete(cursor.filePath);
      return;
    }

    cursor.byteOffset = readResult.nextOffset;
    cursor.remainder = readResult.remainderBytes;

    if (readResult.bytesRead === 0 || (startOffset === 0 && readResult.nextOffset === 0)) {
      // 还没有任何完整行（刚创建 / 首行仍在写入）：等下一次追加。
      cursor.ready = false;
      return;
    }

    const completeText = lines.join('\n');
    lines.length = 0;

    const parsed = parsePiSessionJsonl(completeText, cursor.filePath, this.parserOptions);
    cursor.sessionId = parsed.sessionId;
    cursor.cwd = parsed.cwd;
    cursor.ready = true;

    cursor.seenEntryIds = seenIds;
    cursor.lastEntryId = lastEntryId;

    cursor.callIndex.clear();
    updateCallIndex(cursor.callIndex, parsed.events);

    cursor.previousFactId = parsed.events.at(-1)?.id ?? null;
    cursor.lastTs = parsed.events.at(-1)?.ts ?? cursor.lastTs;

    const warnings = useTailWindow
      ? parsed.warnings.filter((warning) => !isTreeNoise(warning))
      : parsed.warnings;
    this.emit(parsed.events, warnings, true, cursor);
  }

  // --------------------------------------------------------------------------
  // 增量尾随：只读 [byteOffset + remainder.length, size) 新增字节，reset = false
  // --------------------------------------------------------------------------

  private async readIncremental(cursor: FileCursor): Promise<void> {
    let size: number;
    try {
      size = (await stat(cursor.filePath)).size;
    } catch {
      this.tracked.delete(cursor.filePath);
      this.explicitlyWatched.delete(cursor.filePath);
      return;
    }
    const consumedEnd = cursor.byteOffset + cursor.remainder.length;
    if (!cursor.ready || size < consumedEnd || size === consumedEnd) {
      if (!cursor.ready || size < consumedEnd) await this.replayFull(cursor);
      return;
    }

    const start = consumedEnd;
    const length = size - start;
    const chunk = Buffer.allocUnsafe(length);
    let bytesRead = 0;
    try {
      const handle = await open(cursor.filePath, 'r');
      try {
        bytesRead = (await handle.read(chunk, 0, length, start)).bytesRead;
      } finally {
        await handle.close().catch(() => undefined);
      }
    } catch {
      return;
    }
    if (bytesRead <= 0) return;

    const merged = Buffer.concat([cursor.remainder, chunk.subarray(0, bytesRead)]);
    const lastNewline = merged.lastIndexOf(NEWLINE);
    if (lastNewline < 0) {
      // 仍然没有完整行：整段留作 remainder，byteOffset 不动（它指向 remainder 首字节）。
      cursor.remainder = Buffer.from(merged);
      return;
    }

    const completeEnd = lastNewline + 1;
    const completeText = merged.subarray(0, completeEnd).toString('utf8');
    cursor.remainder = Buffer.from(merged.subarray(completeEnd));
    cursor.byteOffset += completeEnd;

    const facts: FactEvent[] = [];
    const warnings: string[] = [];
    let expectedParent = cursor.lastEntryId;

    for (const rawLine of completeText.split('\n')) {
      const line = rawLine.trim();
      if (line.length === 0) continue;

      const obj = tryParseObject(line);
      if (!obj) {
        warnings.push(`追加行 JSON 解析失败，已跳过（${cursor.filePath}）`);
        continue;
      }
      const type = asString(obj['type']);
      if (type === undefined || type === 'session') continue;

      const id = asString(obj['id']);
      const parentRaw = obj['parentId'];
      const parentId =
        parentRaw === null ? null : typeof parentRaw === 'string' ? parentRaw : undefined;

      // `/tree` 切分支（branch_summary 或 parentId 回跳非最新叶子）→ 全量重放保证树形一致。
      const branchJumped =
        type === 'branch_summary' ||
        (typeof parentId === 'string' &&
          expectedParent !== null &&
          parentId !== expectedParent);
      if (branchJumped) {
        await this.replayFull(cursor);
        return;
      }

      if (id !== undefined && id.length > 0) {
        if (cursor.seenEntryIds.has(id)) {
          // 重复行（append-only 日志不该出现）：跳过避免事实 id 冲突。
          expectedParent = id;
          continue;
        }
        addSeenEntryId(cursor.seenEntryIds, id);
        cursor.lastEntryId = id;
        expectedParent = id;
      }

      const isolated = parsePiSessionJsonl(
        buildIsolatedContent(cursor, parentId, line),
        cursor.filePath,
        this.parserOptions,
      );
      for (const warning of isolated.warnings) {
        if (!isTreeNoise(warning)) warnings.push(warning);
      }

      let first = true;
      for (const fact of isolated.events) {
        if (fact.kind === 'session_meta') continue;
        let next = first ? reattachParent(fact, cursor.previousFactId) : fact;
        if (next.kind === 'action_finished' && next.tool === 'unknown') {
          const known = cursor.callIndex.get(next.callId);
          if (known !== undefined) next = withKnownTool(next, known);
        }
        first = false;
        facts.push(next);
        cursor.previousFactId = next.id;
        cursor.lastTs = Math.max(cursor.lastTs, next.ts);
        updateCallIndex(cursor.callIndex, [next]);
      }
    }

    if (facts.length > 0) this.emit(facts, warnings, false, cursor);
  }

  // --------------------------------------------------------------------------
  // 发射
  // --------------------------------------------------------------------------

  private emit(
    events: readonly FactEvent[],
    warnings: readonly string[],
    reset: boolean,
    cursor: FileCursor,
  ): void {
    const onBatch = this.onBatch;
    if (!this.running || onBatch === undefined) return;
    this.recordActivity();
    const batch: LiveFactsBatch = {
      sessionId: cursor.sessionId,
      agentType: PI_AGENT_TYPE,
      cwd: cursor.cwd,
      sourcePath: cursor.filePath,
      events,
      reset,
      warnings,
    };
    try {
      onBatch(batch);
    } catch {
      // 消费者异常不能中断尾随循环。
    }
  }
}
