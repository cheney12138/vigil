// ============================================================================
// WorkBuddy JSONL 实时增量尾随监听适配器（LiveIngestionPort 实现）
//
// 要点：
// 1. 同时监听主会话 `<sanitized-cwd>/<sessionId>.jsonl` 与子会话
//    `<sanitized-cwd>/<parentSessionId>/subagents/agent-<agentId>.jsonl`；
// 2. 跳过 `tool-results/` 目录与 `*.file-rollback.ndjson` 文件；
// 3. 自动读取 `<workBuddyRoot>/workbuddy.db` 补全 `cwd` 与 `model`；
// 4. UTF-8 安全字节偏移尾随 + 截断 `reset: true` 全量重放 + `watchFile(filePath)`。
// ============================================================================

import { open, readdir, stat } from 'node:fs/promises';
import path from 'node:path';

import type { FactEvent } from '../../domain/types.js';
import type { LiveFactsBatch, LiveIngestionPort } from '../../ports/live.js';
import {
  DEFAULT_HEADER_SNIFF_BYTES,
  DEFAULT_INITIAL_REPLAY_TAIL_BYTES,
  DEFAULT_MAX_INITIAL_REPLAY_BYTES,
  readFileLinesChunked,
  readLeadingLines,
  resolveInitialReplayOffset,
} from '../shared/chunked-file-reader.js';
import {
  defaultWorkBuddyProjectsDir,
  defaultWorkBuddyRoot,
  readWorkBuddySessions,
  type WorkBuddyDbSessionMeta,
} from './db-reader.js';
import {
  inspectWorkBuddySourcePath,
  WORKBUDDY_AGENT_TYPE,
  WorkBuddySessionParser,
  type WorkBuddyParserOptions,
} from './parser.js';

const DEFAULT_POLL_INTERVAL_MS = 800;
const DEFAULT_IDLE_BACKOFF_START_MS = 5 * 60 * 1000;
const BACKOFF_STEP_1_MS = 3_000;
const BACKOFF_STEP_2_MS = 10_000;
const DEFAULT_MAX_ACTIVE_FILES = 16;
const DEFAULT_ACTIVE_WINDOW_MS = 12 * 60 * 60 * 1000;
const EVICTION_QUIET_MS = 60_000;
const DISCOVERY_THROTTLE_MAX_MS = 4_000;
const DB_REFRESH_TTL_MS = 10_000;
const MAX_WALK_DEPTH = 4;
const REPLAY_EMIT_CHUNK_EVENTS = 2_000;
const NEWLINE = 0x0a;

export interface WorkBuddyLiveTailerOptions extends WorkBuddyParserOptions {
  workBuddyRoot?: string;
  projectsDir?: string;
  pollIntervalMs?: number;
  idleBackoffStartMs?: number;
  now?: () => number;
  maxActiveFiles?: number;
  activeWindowMs?: number;
  maxFullReplayBytes?: number;
  tailWindowBytes?: number;
  onLog?: (message: string) => void;
}

interface FileCursor {
  readonly filePath: string;
  parser: WorkBuddySessionParser;
  byteOffset: number;
  remainder: Buffer;
  lastMtimeMs: number;
  lastSize: number;
  ready: boolean;
}

export class WorkBuddyLiveTailer implements LiveIngestionPort {
  private readonly workBuddyRoot: string;
  private readonly projectsDir: string;
  private readonly pollIntervalMs: number;
  private readonly idleBackoffStartMs: number;
  private readonly now: () => number;
  private readonly maxActiveFiles: number;
  private readonly activeWindowMs: number;
  private readonly maxFullReplayBytes: number;
  private readonly tailWindowBytes: number;
  private readonly parserOptions: WorkBuddyParserOptions;
  private readonly onLog: ((message: string) => void) | undefined;

  private readonly tracked = new Map<string, FileCursor>();
  private readonly explicitlyWatched = new Set<string>();
  private readonly pendingWatch = new Set<string>();
  private dbSessions: ReadonlyMap<string, WorkBuddyDbSessionMeta> = new Map();
  private dbSignature: string | undefined;
  private lastDbRefreshAt = 0;

  private onBatch: ((batch: LiveFactsBatch) => void) | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private currentScheduledDelayMs = 0;
  private lastActivityAtMs = 0;
  private lastDiscoveryAtMs = 0;
  private pendingWake = false;
  private ticking = false;
  private running = false;

  constructor(options?: WorkBuddyLiveTailerOptions) {
    this.workBuddyRoot = options?.workBuddyRoot ?? defaultWorkBuddyRoot();
    this.projectsDir = options?.projectsDir ?? defaultWorkBuddyProjectsDir(this.workBuddyRoot);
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
    this.maxFullReplayBytes =
      options?.maxFullReplayBytes !== undefined &&
      Number.isFinite(options.maxFullReplayBytes) &&
      options.maxFullReplayBytes > 0
        ? Math.floor(options.maxFullReplayBytes)
        : DEFAULT_MAX_INITIAL_REPLAY_BYTES;
    this.tailWindowBytes =
      options?.tailWindowBytes !== undefined &&
      Number.isFinite(options.tailWindowBytes) &&
      options.tailWindowBytes > 0
        ? Math.floor(options.tailWindowBytes)
        : DEFAULT_INITIAL_REPLAY_TAIL_BYTES;
    this.onLog = options?.onLog;
    this.parserOptions = {
      ...(options?.classifyAction !== undefined ? { classifyAction: options.classifyAction } : {}),
      ...(options?.normalizeErrorFingerprint !== undefined
        ? { normalizeErrorFingerprint: options.normalizeErrorFingerprint }
        : {}),
      ...(options?.parentSessionId !== undefined
        ? { parentSessionId: options.parentSessionId }
        : {}),
      ...(options?.initialCwd !== undefined ? { initialCwd: options.initialCwd } : {}),
    };
  }

  async start(onBatch: (batch: LiveFactsBatch) => void): Promise<void> {
    if (this.running) return;
    this.onBatch = onBatch;
    this.running = true;
    this.lastActivityAtMs = this.now();
    this.lastDiscoveryAtMs = 0;
    this.pendingWake = false;

    await this.refreshDbSessions(true);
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
    this.dbSignature = undefined;
    this.lastDbRefreshAt = 0;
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

  async watchFile(filePath: string): Promise<void> {
    const resolved = path.resolve(filePath);
    this.recordActivity();
    this.explicitlyWatched.add(resolved);
    if (!this.running) {
      this.pendingWatch.add(resolved);
      return;
    }
    await this.refreshDbSessions(false);
    const existing = this.tracked.get(resolved);
    if (existing !== undefined) {
      await this.refresh(existing);
    } else {
      const cursor = this.createCursor(resolved);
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

  private async refreshDbSessions(force: boolean): Promise<void> {
    const dbPath = path.join(this.workBuddyRoot, 'workbuddy.db');
    const [dbStat, walStat] = await Promise.all([
      stat(dbPath).catch(() => undefined),
      stat(`${dbPath}-wal`).catch(() => undefined),
    ]);
    const sig =
      `${dbStat !== undefined ? `${dbStat.mtimeMs}:${dbStat.size}` : 'missing'}|` +
      `${walStat !== undefined ? `${walStat.mtimeMs}:${walStat.size}` : 'missing'}`;
    const now = this.now();
    if (!force && sig === this.dbSignature && now - this.lastDbRefreshAt < DB_REFRESH_TTL_MS) {
      return;
    }
    this.dbSignature = sig;
    this.lastDbRefreshAt = now;
    this.dbSessions = readWorkBuddySessions({ workBuddyRoot: this.workBuddyRoot });
  }

  private lookupDbMeta(filePath: string): WorkBuddyDbSessionMeta | undefined {
    const pathInfo = inspectWorkBuddySourcePath(filePath);
    return (
      this.dbSessions.get(pathInfo.sessionId) ??
      (pathInfo.parentSession !== undefined
        ? this.dbSessions.get(pathInfo.parentSession)
        : undefined)
    );
  }

  private createCursor(filePath: string): FileCursor {
    return {
      filePath,
      parser: this.createParser(filePath),
      byteOffset: 0,
      remainder: Buffer.alloc(0),
      lastMtimeMs: -1,
      lastSize: -1,
      ready: false,
    };
  }

  private createParser(filePath: string): WorkBuddySessionParser {
    const dbMeta = this.lookupDbMeta(filePath);
    return new WorkBuddySessionParser({
      ...this.parserOptions,
      initialCwd: this.parserOptions.initialCwd ?? dbMeta?.cwd,
      ...(dbMeta?.model !== undefined ? { initialModel: dbMeta.model } : {}),
      sourcePath: filePath,
    });
  }

  private async tick(): Promise<void> {
    if (!this.running || this.ticking) return;
    this.ticking = true;
    try {
      await this.refreshDbSessions(false);
      for (const cursor of [...this.tracked.values()]) {
        if (!this.running) return;
        const dbMeta = this.lookupDbMeta(cursor.filePath);
        cursor.parser.backfillContext(dbMeta?.cwd, dbMeta?.model);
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
    } catch (error) {
      this.onLog?.(`WorkBuddy tailer tick 异常: ${(error as Error).message}`);
    } finally {
      this.ticking = false;
    }
  }

  private async refresh(cursor: FileCursor): Promise<void> {
    let info;
    try {
      info = await stat(cursor.filePath);
    } catch {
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

    const consumedEnd = cursor.byteOffset + cursor.remainder.length;
    if (!cursor.ready || info.size < consumedEnd) {
      await this.replayFull(cursor);
      return;
    }
    if (info.size === consumedEnd) return;
    await this.readIncremental(cursor, info.size);
  }

  private async scanActiveFiles(
    now: number,
  ): Promise<readonly { readonly filePath: string; readonly modifiedAt: number }[]> {
    const threshold = now - this.activeWindowMs;
    const found: Array<{ filePath: string; modifiedAt: number }> = [];

    const walk = async (dir: string, depth: number): Promise<void> => {
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (entry.name === 'tool-results') continue;
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (depth < MAX_WALK_DEPTH) await walk(fullPath, depth + 1);
          continue;
        }
        if (
          !entry.isFile() ||
          !entry.name.endsWith('.jsonl') ||
          entry.name.endsWith('.file-rollback.ndjson')
        ) {
          continue;
        }
        try {
          const info = await stat(fullPath);
          if (info.mtimeMs >= threshold) {
            found.push({ filePath: fullPath, modifiedAt: info.mtimeMs });
          }
        } catch {
          // Ignore concurrently removed files.
        }
      }
    };

    await walk(this.projectsDir, 0);
    found.sort((a, b) => b.modifiedAt - a.modifiedAt);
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
      const cursor = this.createCursor(resolved);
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
      const cursor = this.createCursor(resolved);
      this.tracked.set(resolved, cursor);
      await this.replayFull(cursor);
    }
  }

  private async replayFull(cursor: FileCursor): Promise<void> {
    let fileSize = 0;
    try {
      fileSize = (await stat(cursor.filePath)).size;
    } catch {
      this.tracked.delete(cursor.filePath);
      this.explicitlyWatched.delete(cursor.filePath);
      return;
    }

    const startOffset = resolveInitialReplayOffset(
      fileSize,
      this.maxFullReplayBytes,
      this.tailWindowBytes,
    );
    const parser = this.createParser(cursor.filePath);
    let events: FactEvent[] = [];
    let warnings: string[] = [];

    if (startOffset > 0) {
      const leadLines = await readLeadingLines(cursor.filePath, 3, DEFAULT_HEADER_SNIFF_BYTES);
      let fedSessionMeta = false;
      let fallbackCwd: string | undefined;
      let fallbackModel: string | undefined;
      for (const raw of leadLines) {
        try {
          const obj = JSON.parse(raw) as unknown;
          if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) continue;
          const record = obj as Record<string, unknown>;
          if (record['type'] === 'session-meta') {
            const res = parser.feed(raw);
            for (const ev of res.events) events.push(ev);
            for (const w of res.warnings) warnings.push(w);
            fedSessionMeta = true;
            break;
          }
          if (fallbackCwd === undefined && typeof record['cwd'] === 'string') {
            const trimmed = record['cwd'].trim();
            if (trimmed.length > 0) fallbackCwd = trimmed;
          }
          if (fallbackModel === undefined && typeof record['model'] === 'string') {
            const trimmed = record['model'].trim();
            if (trimmed.length > 0) fallbackModel = trimmed;
          }
        } catch {
          // 忽略损坏的首行元数据
        }
      }
      if (!fedSessionMeta && (fallbackCwd !== undefined || fallbackModel !== undefined)) {
        parser.backfillContext(fallbackCwd, fallbackModel);
      }
    }

    cursor.parser = parser;
    let emittedAny = false;
    let batchLines: string[] = [];
    let batchChars = 0;

    const emitBuffered = (): void => {
      if (events.length === 0) return;
      let chunkEvents = events;
      const chunkWarnings = warnings;
      events = [];
      warnings = [];
      const isReset = !emittedAny;
      if (isReset && !parser.isMetaEmitted) {
        const meta = parser.buildSessionMeta(parser.lastTimestamp);
        const first = chunkEvents[0];
        if (first !== undefined && first.parentId === null) {
          chunkEvents = [meta, { ...first, parentId: meta.id } as FactEvent, ...chunkEvents.slice(1)];
        } else {
          chunkEvents = [meta, ...chunkEvents];
        }
      }
      emittedAny = true;
      this.emit(chunkEvents, chunkWarnings, isReset, cursor);
    };

    const flushBatch = (): void => {
      if (batchLines.length === 0) return;
      const res = parser.feed(batchLines.join('\n'));
      for (const ev of res.events) events.push(ev);
      for (const w of res.warnings) warnings.push(w);
      batchLines = [];
      batchChars = 0;
      if (events.length >= REPLAY_EMIT_CHUNK_EVENTS) {
        emitBuffered();
      }
    };

    let readResult;
    try {
      readResult = await readFileLinesChunked(
        cursor.filePath,
        (line) => {
          batchLines.push(line);
          batchChars += line.length;
          if (batchChars >= 128 * 1024) {
            flushBatch();
          }
        },
        startOffset > 0 ? { startOffset, discardPartialFirstLine: true } : undefined,
      );
    } catch {
      this.tracked.delete(cursor.filePath);
      this.explicitlyWatched.delete(cursor.filePath);
      return;
    }

    cursor.byteOffset = readResult.nextOffset;
    cursor.remainder = readResult.remainderBytes;

    if (readResult.bytesRead === 0 || (startOffset === 0 && readResult.nextOffset === 0)) {
      cursor.ready = false;
      return;
    }

    flushBatch();
    cursor.ready = true;

    if (!emittedAny && events.length === 0 && !parser.isMetaEmitted) {
      events.push(parser.buildSessionMeta(parser.lastTimestamp));
    }
    emitBuffered();
  }

  private async readIncremental(cursor: FileCursor, size: number): Promise<void> {
    const consumedEnd = cursor.byteOffset + cursor.remainder.length;
    if (!cursor.ready || size < consumedEnd) {
      await this.replayFull(cursor);
      return;
    }
    if (size === consumedEnd) return;

    const length = size - consumedEnd;
    const chunk = Buffer.allocUnsafe(length);
    let bytesRead = 0;
    try {
      const handle = await open(cursor.filePath, 'r');
      try {
        bytesRead = (await handle.read(chunk, 0, length, consumedEnd)).bytesRead;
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
      cursor.remainder = Buffer.from(merged);
      return;
    }

    const completeEnd = lastNewline + 1;
    const completeText = merged.subarray(0, completeEnd).toString('utf8');
    cursor.remainder = Buffer.from(merged.subarray(completeEnd));
    cursor.byteOffset += completeEnd;

    const { events, warnings } = cursor.parser.feed(completeText);
    if (events.length > 0) {
      this.emit(events, warnings, false, cursor);
    }
  }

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
      sessionId: cursor.parser.knownSessionId,
      agentType: WORKBUDDY_AGENT_TYPE,
      cwd: cursor.parser.knownCwd,
      sourcePath: cursor.filePath,
      events,
      reset,
      warnings,
    };
    try {
      onBatch(batch);
    } catch (error) {
      this.onLog?.(`WorkBuddy tailer onBatch 异常: ${(error as Error).message}`);
    }
  }
}
