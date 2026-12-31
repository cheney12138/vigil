// ============================================================================
// GitHub Copilot CLI (`copilot`) 实时增量尾随监听适配器（LiveIngestionPort 实现）
//
// 要点：
// 1. 扫描 `<copilotRoot>/session-state/*/events.jsonl` 会话文件；
// 2. 按 UTF-8 安全字节偏移增量尾随（截断时 `reset: true` 全量重放）；
// 3. 目录不存在时安静等待不报错；
// 4. 支持 `watchFile(filePath)` 即时唤醒；所有批均携带 `agentType: 'copilot'`。
// ============================================================================

import { open, stat } from 'node:fs/promises';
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
  COPILOT_AGENT_TYPE,
  CopilotSessionParser,
  type CopilotParserOptions,
} from './parser.js';
import {
  collectCopilotSessionFiles,
  defaultCopilotRoot,
  defaultCopilotSessionStateDir,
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
const NEWLINE = 0x0a;

export interface CopilotLiveTailerOptions extends CopilotParserOptions {
  readonly copilotRoot?: string;
  readonly sessionStateDir?: string;
  readonly pollIntervalMs?: number;
  readonly idleBackoffStartMs?: number;
  readonly now?: () => number;
  readonly maxActiveFiles?: number;
  readonly activeWindowMs?: number;
  readonly maxFullReplayBytes?: number;
  readonly tailWindowBytes?: number;
  readonly onLog?: (message: string) => void;
}

interface FileCursor {
  readonly filePath: string;
  parser: CopilotSessionParser;
  byteOffset: number;
  remainder: Buffer;
  lastMtimeMs: number;
  lastSize: number;
  ready: boolean;
}

export class CopilotLiveTailer implements LiveIngestionPort {
  private readonly sessionStateDir: string;
  private readonly pollIntervalMs: number;
  private readonly idleBackoffStartMs: number;
  private readonly now: () => number;
  private readonly maxActiveFiles: number;
  private readonly activeWindowMs: number;
  private readonly maxFullReplayBytes: number;
  private readonly tailWindowBytes: number;
  private readonly parserOptions: CopilotParserOptions;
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

  constructor(options?: CopilotLiveTailerOptions) {
    const copilotRoot = options?.copilotRoot ?? defaultCopilotRoot();
    this.sessionStateDir = options?.sessionStateDir ?? defaultCopilotSessionStateDir(copilotRoot);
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
      parser: this.createParser(filePath),
      byteOffset: 0,
      remainder: Buffer.alloc(0),
      lastMtimeMs: -1,
      lastSize: -1,
      ready: false,
    };
  }

  private createParser(filePath: string): CopilotSessionParser {
    return new CopilotSessionParser({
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
      this.onLog?.(`Copilot tailer tick 异常: ${(error as Error).message}`);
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

  private async discoverNewFiles(): Promise<void> {
    const now = this.now();
    this.lastDiscoveryAtMs = now;
    const threshold = now - this.activeWindowMs;
    const candidates = await collectCopilotSessionFiles(this.sessionStateDir, threshold);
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
      for (const raw of leadLines) {
        try {
          const obj = JSON.parse(raw) as unknown;
          if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) continue;
          const rawType = (obj as Record<string, unknown>)['type'];
          const typeNorm = typeof rawType === 'string' ? rawType.trim().toLowerCase() : '';
          if (typeNorm === 'session.start' || typeNorm === 'session_start') {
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
      agentType: COPILOT_AGENT_TYPE,
      cwd: cursor.parser.knownCwd,
      sourcePath: cursor.filePath,
      events,
      reset,
      warnings,
    };
    try {
      onBatch(batch);
    } catch (error) {
      this.onLog?.(`Copilot tailer onBatch 异常: ${(error as Error).message}`);
    }
  }
}
