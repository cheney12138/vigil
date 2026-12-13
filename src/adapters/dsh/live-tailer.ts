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
import { readFileLinesChunked } from '../shared/chunked-file-reader.js';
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
const DEFAULT_MAX_ACTIVE_FILES = 16;
const DEFAULT_ACTIVE_WINDOW_MS = 12 * 60 * 60 * 1000;
const NEWLINE = 0x0a;

export interface DshLiveTailerOptions extends DshParserOptions {
  readonly dshRoot?: string;
  readonly sessionsDir?: string;
  readonly pollIntervalMs?: number;
  readonly maxActiveFiles?: number;
  readonly activeWindowMs?: number;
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
  ready: boolean;
}

export class DshLiveTailer implements LiveIngestionPort {
  private readonly sessionsDir: string;
  private readonly pollIntervalMs: number;
  private readonly maxActiveFiles: number;
  private readonly activeWindowMs: number;
  private readonly parserOptions: DshParserOptions;
  private readonly onLog: ((message: string) => void) | undefined;

  private readonly tracked = new Map<string, FileCursor>();
  private readonly pendingWatch = new Set<string>();

  private onBatch: ((batch: LiveFactsBatch) => void) | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  private ticking = false;
  private running = false;

  constructor(options?: DshLiveTailerOptions) {
    const dshRoot = options?.dshRoot ?? defaultDshRoot();
    this.sessionsDir = options?.sessionsDir ?? defaultDshSessionsDir(dshRoot);
    this.pollIntervalMs =
      options?.pollIntervalMs !== undefined && options.pollIntervalMs > 0
        ? Math.floor(options.pollIntervalMs)
        : DEFAULT_POLL_INTERVAL_MS;
    this.maxActiveFiles =
      options?.maxActiveFiles !== undefined && options.maxActiveFiles > 0
        ? Math.floor(options.maxActiveFiles)
        : DEFAULT_MAX_ACTIVE_FILES;
    this.activeWindowMs =
      options?.activeWindowMs !== undefined && options.activeWindowMs > 0
        ? Math.floor(options.activeWindowMs)
        : DEFAULT_ACTIVE_WINDOW_MS;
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

    await this.loadExplicitFiles(this.pendingWatch);
    this.pendingWatch.clear();
    await this.discoverNewFiles();

    if (!this.running) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, this.pollIntervalMs);
    const timer = this.timer as { unref?: () => void };
    timer.unref?.();
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    this.onBatch = undefined;
    this.ticking = false;
    this.tracked.clear();
    this.pendingWatch.clear();
  }

  async watchFile(filePath: string): Promise<void> {
    const resolved = path.resolve(filePath);
    if (!this.running) {
      this.pendingWatch.add(resolved);
      return;
    }
    const existing = this.tracked.get(resolved);
    if (existing !== undefined) {
      await this.refresh(existing);
      return;
    }
    const cursor = this.createCursor(resolved);
    this.tracked.set(resolved, cursor);
    await this.refresh(cursor);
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
      await this.discoverNewFiles();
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
      return;
    }

    if (cursor.isZstd) {
      if (cursor.ready && info.mtimeMs === cursor.lastMtimeMs && info.size === cursor.lastSize) {
        return;
      }
      await this.refreshZstd(cursor, info.mtimeMs, info.size);
      return;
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
      return;
    }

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
    const threshold = Date.now() - this.activeWindowMs;
    const candidates = await collectDshSessionFiles(this.sessionsDir, threshold);
    candidates.sort((a, b) => b.modifiedAt - a.modifiedAt);

    for (const candidate of candidates) {
      if (!this.running) return;
      const resolved = path.resolve(candidate.filePath);
      if (this.tracked.has(resolved)) continue;
      if (this.tracked.size >= this.maxActiveFiles) return;
      const cursor = this.createCursor(resolved);
      this.tracked.set(resolved, cursor);
      await this.refresh(cursor);
    }
  }

  private async loadExplicitFiles(paths: Iterable<string>): Promise<void> {
    for (const filePath of paths) {
      if (!this.running) return;
      const resolved = path.resolve(filePath);
      if (this.tracked.has(resolved)) continue;
      const cursor = this.createCursor(resolved);
      this.tracked.set(resolved, cursor);
      await this.refresh(cursor);
    }
  }

  private async replayFullJsonl(cursor: FileCursor): Promise<void> {
    const parser = this.createParser(cursor.filePath);
    const events: FactEvent[] = [];
    const warnings: string[] = [];
    let batchLines: string[] = [];
    let batchChars = 0;
    const flushBatch = (): void => {
      if (batchLines.length === 0) return;
      const res = parser.feed(batchLines.join('\n'));
      for (const ev of res.events) events.push(ev);
      for (const w of res.warnings) warnings.push(w);
      batchLines = [];
      batchChars = 0;
    };

    let readResult;
    try {
      readResult = await readFileLinesChunked(cursor.filePath, (line) => {
        batchLines.push(line);
        batchChars += line.length;
        if (batchChars >= 128 * 1024) {
          flushBatch();
        }
      });
    } catch {
      this.tracked.delete(cursor.filePath);
      return;
    }

    cursor.byteOffset = readResult.nextOffset;
    cursor.remainder = readResult.remainderBytes;
    cursor.parser = parser;

    if (readResult.nextOffset === 0) {
      cursor.ready = false;
      return;
    }

    flushBatch();
    cursor.ready = true;

    if (events.length > 0) {
      this.emit(events, warnings, true, cursor);
    }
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
