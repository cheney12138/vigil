// ============================================================================
// DeepSeek Harness (`dsh`) 实时增量尾随监听适配器（LiveIngestionPort 实现）
//
// 要点：
// 1. 递归扫描 `<dshRoot>/sessions/` 下的 `.jsonl` 与 `.jsonl.zstd` 会话文件；
// 2. `.jsonl` 文件按 UTF-8 安全字节偏移增量尾随（截断时 `reset: true` 全量重放）；
// 3. `.jsonl.zstd` 文件在 `mtimeMs` / `size` 变化时重新解压，通过 `feedSnapshot`
//    配合 `lineCounter` 与 `seenSeqs` 仅发射新增 `FactEvent[]`（绝不重复 emit）；
// 4. 支持 `watchFile(filePath)` 即时唤醒；所有批均携带 `agentType: 'dsh'`。
// ============================================================================

import { open, readFile, stat } from 'node:fs/promises';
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
  DSH_AGENT_TYPE,
  DshSessionParser,
  decodeDshSessionBuffer,
  isDshZstdPath,
  type DshParserOptions,
} from './parser.js';
import {
  collectDshSessionFiles,
  defaultDshRoot,
  defaultDshSessionsDir,
} from './session-discovery.js';

const DEFAULT_POLL_INTERVAL_MS = 800;
const DEFAULT_IDLE_BACKOFF_START_MS = 5 * 60 * 1000;
const BACKOFF_STEP_1_MS = 3_000;
const BACKOFF_STEP_2_MS = 10_000;
const DEFAULT_MAX_ACTIVE_FILES = 16;
const DEFAULT_ACTIVE_WINDOW_MS = 12 * 60 * 60 * 1000;
const EVICTION_QUIET_MS = 60_000;
const DISCOVERY_THROTTLE_MAX_MS = 4_000;
const REPLAY_EMIT_CHUNK_EVENTS = 2_000;
const MAX_ZSTD_FILE_BYTES = 32 * 1024 * 1024;
const ZSTD_DECOMPRESS_COOLDOWN_MS = 3_000;
const NEWLINE = 0x0a;

export interface DshLiveTailerOptions extends DshParserOptions {
  readonly dshRoot?: string;
  readonly sessionsDir?: string;
  readonly pollIntervalMs?: number;
  readonly idleBackoffStartMs?: number;
  readonly now?: () => number;
  readonly maxActiveFiles?: number;
  readonly activeWindowMs?: number;
  readonly maxFullReplayBytes?: number;
  readonly tailWindowBytes?: number;
  readonly maxZstdFileBytes?: number;
  readonly zstdDecompressCooldownMs?: number;
  readonly onLog?: (message: string) => void;
}

interface FileCursor {
  readonly filePath: string;
  readonly isZstd: boolean;
  parser: DshSessionParser;
  byteOffset: number;
  remainder: Buffer;
  lastMtimeMs: number;
  lastSize: number;
  lastZstdDecompressAtMs: number;
  zstdOversizeWarned: boolean;
  ready: boolean;
}

export class DshLiveTailer implements LiveIngestionPort {
  private readonly sessionsDir: string;
  private readonly pollIntervalMs: number;
  private readonly idleBackoffStartMs: number;
  private readonly now: () => number;
  private readonly maxActiveFiles: number;
  private readonly activeWindowMs: number;
  private readonly maxFullReplayBytes: number;
  private readonly tailWindowBytes: number;
  private readonly maxZstdFileBytes: number;
  private readonly zstdDecompressCooldownMs: number;
  private readonly parserOptions: DshParserOptions;
  private readonly onLog: ((message: string) => void) | undefined;

  private readonly tracked = new Map<string, FileCursor>();
  private readonly explicitlyWatched = new Set<string>();
  private readonly pendingWatch = new Set<string>();

  private onBatch: ((batch: LiveFactsBatch) => void) | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private currentScheduledDelayMs = 0;
  private lastActivityAtMs = 0;
  private lastDiscoveryAtMs = 0;
  private pendingWake = false;
  private ticking = false;
  private running = false;

  constructor(options?: DshLiveTailerOptions) {
    const dshRoot = options?.dshRoot ?? defaultDshRoot();
    this.sessionsDir = options?.sessionsDir ?? defaultDshSessionsDir(dshRoot);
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
    this.maxZstdFileBytes =
      options?.maxZstdFileBytes !== undefined &&
      Number.isFinite(options.maxZstdFileBytes) &&
      options.maxZstdFileBytes > 0
        ? Math.floor(options.maxZstdFileBytes)
        : MAX_ZSTD_FILE_BYTES;
    this.zstdDecompressCooldownMs =
      options?.zstdDecompressCooldownMs !== undefined &&
      Number.isFinite(options.zstdDecompressCooldownMs) &&
      options.zstdDecompressCooldownMs >= 0
        ? Math.floor(options.zstdDecompressCooldownMs)
        : ZSTD_DECOMPRESS_COOLDOWN_MS;
    this.onLog = options?.onLog;
    this.parserOptions = {
      ...(options?.classifyAction !== undefined ? { classifyAction: options.classifyAction } : {}),
      ...(options?.normalizeErrorFingerprint !== undefined
        ? { normalizeErrorFingerprint: options.normalizeErrorFingerprint }
        : {}),
      ...(options?.parentSessionId !== undefined
        ? { parentSessionId: options.parentSessionId }
        : {}),
    };
  }

  async start(onBatch: (batch: LiveFactsBatch) => void): Promise<void> {
    if (this.running) return;
    this.onBatch = onBatch;
    this.running = true;
    this.lastActivityAtMs = this.now();
    this.lastDiscoveryAtMs = 0;
    this.pendingWake = false;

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
    const existing = this.tracked.get(resolved);
    if (existing !== undefined) {
      await this.refresh(existing);
    } else {
      const cursor = this.createCursor(resolved);
      this.tracked.set(resolved, cursor);
      await this.refresh(cursor);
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

  private createCursor(filePath: string): FileCursor {
    return {
      filePath,
      isZstd: isDshZstdPath(filePath),
      parser: this.createParser(filePath),
      byteOffset: 0,
      remainder: Buffer.alloc(0),
      lastMtimeMs: -1,
      lastSize: -1,
      lastZstdDecompressAtMs: 0,
      zstdOversizeWarned: false,
      ready: false,
    };
  }

  private createParser(filePath: string): DshSessionParser {
    return new DshSessionParser({
      ...this.parserOptions,
      sourcePath: filePath,
    });
  }

  private async tick(): Promise<void> {
    if (!this.running || this.ticking) return;
    this.ticking = true;
    try {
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
    } catch (error) {
      this.onLog?.(`DSH tailer tick 异常: ${(error as Error).message}`);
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

    if (cursor.isZstd) {
      if (info.size > this.maxZstdFileBytes) {
        cursor.lastMtimeMs = info.mtimeMs;
        cursor.lastSize = info.size;
        cursor.ready = true;
        if (!cursor.zstdOversizeWarned) {
          cursor.zstdOversizeWarned = true;
          this.onLog?.(
            `DSH zstd 文件超过上限（${info.size} > ${this.maxZstdFileBytes} 字节），已跳过解压: ${cursor.filePath}`,
          );
        }
        return;
      }
      cursor.zstdOversizeWarned = false;
      if (cursor.ready && info.mtimeMs === cursor.lastMtimeMs && info.size === cursor.lastSize) {
        return;
      }
      if (cursor.ready) {
        const now = this.now();
        if (
          cursor.lastZstdDecompressAtMs > 0 &&
          now >= cursor.lastZstdDecompressAtMs &&
          now - cursor.lastZstdDecompressAtMs < this.zstdDecompressCooldownMs
        ) {
          return;
        }
        this.recordActivity();
      }
      await this.refreshZstd(cursor, info.mtimeMs, info.size);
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

    const consumedEnd = cursor.byteOffset + cursor.remainder.length;
    if (!cursor.ready || info.size < consumedEnd) {
      await this.replayFullJsonl(cursor);
      return;
    }
    if (info.size === consumedEnd) return;
    await this.readIncrementalJsonl(cursor, info.size);
  }

  private async refreshZstd(cursor: FileCursor, mtimeMs: number, size: number): Promise<void> {
    let buffer: Buffer;
    try {
      buffer = await readFile(cursor.filePath);
    } catch {
      this.tracked.delete(cursor.filePath);
      this.explicitlyWatched.delete(cursor.filePath);
      return;
    }

    cursor.lastZstdDecompressAtMs = this.now();
    const decoded = decodeDshSessionBuffer(buffer, cursor.filePath);
    cursor.lastMtimeMs = mtimeMs;
    cursor.lastSize = size;

    if (!decoded.supported) {
      if (!cursor.ready && decoded.warnings.length > 0) {
        this.onLog?.(decoded.warnings[0]!);
      }
      cursor.ready = true;
      return;
    }

    if (decoded.text.length === 0) {
      if (decoded.warnings.length > 0) {
        this.onLog?.(decoded.warnings[0]!);
      }
      return;
    }

    const lines = decoded.text.split(/\r?\n/u);
    if (lines.length > 0 && lines[lines.length - 1] === '') {
      lines.pop();
    }

    const isInitial = !cursor.ready;
    let reset = isInitial;
    if (cursor.ready && lines.length < cursor.parser.knownLineCount) {
      cursor.parser = this.createParser(cursor.filePath);
      reset = true;
    }

    const { events, warnings } = cursor.parser.feedSnapshot(decoded.text);
    cursor.ready = true;

    if (events.length > 0) {
      this.emit(events, [...decoded.warnings, ...warnings], reset, cursor);
    }
  }

  private async discoverNewFiles(): Promise<void> {
    const now = this.now();
    this.lastDiscoveryAtMs = now;
    const threshold = now - this.activeWindowMs;
    const candidates = await collectDshSessionFiles(this.sessionsDir, threshold);
    candidates.sort((a, b) => b.modifiedAt - a.modifiedAt);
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
      await this.refresh(cursor);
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
      await this.refresh(cursor);
    }
  }

  private async replayFullJsonl(cursor: FileCursor): Promise<void> {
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
      for (let i = 0; i < leadLines.length; i += 1) {
        const raw = leadLines[i]!;
        try {
          const obj = JSON.parse(raw) as unknown;
          if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) continue;
          const record = obj as Record<string, unknown>;
          const rawType = typeof record['type'] === 'string' ? record['type'].trim().toLowerCase() : undefined;
          const isExplicitHeader =
            rawType === 'session_header' ||
            rawType === 'session/header' ||
            rawType === 'header' ||
            rawType === 'session';
          const isImplicitHeader =
            i === 0 &&
            rawType === undefined &&
            (typeof record['id'] === 'string' ||
              typeof record['sessionId'] === 'string' ||
              typeof record['session_id'] === 'string' ||
              record['createdAt'] !== undefined ||
              record['created_at'] !== undefined ||
              typeof record['workspace'] === 'string' ||
              typeof record['projectDir'] === 'string' ||
              typeof record['agentPreset'] === 'string');
          if (isExplicitHeader || isImplicitHeader) {
            const res = parser.feed(raw);
            for (const ev of res.events) events.push(ev);
            for (const w of res.warnings) warnings.push(w);
            break;
          }
        } catch {
          // 忽略损坏的首行元数据
        }
      }
    }

    cursor.parser = parser;
    let emittedAny = false;
    let batchLines: string[] = [];
    let batchChars = 0;

    const emitBuffered = (): void => {
      if (events.length === 0) return;
      const chunkEvents = events;
      const chunkWarnings = warnings;
      events = [];
      warnings = [];
      const isReset = !emittedAny;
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
    emitBuffered();
  }

  private async readIncrementalJsonl(cursor: FileCursor, size: number): Promise<void> {
    const consumedEnd = cursor.byteOffset + cursor.remainder.length;
    if (!cursor.ready || size < consumedEnd) {
      await this.replayFullJsonl(cursor);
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
      agentType: DSH_AGENT_TYPE,
      cwd: cursor.parser.knownCwd,
      sourcePath: cursor.filePath,
      events,
      reset,
      warnings,
    };
    try {
      onBatch(batch);
    } catch (error) {
      this.onLog?.(`DSH tailer onBatch 异常: ${(error as Error).message}`);
    }
  }
}
