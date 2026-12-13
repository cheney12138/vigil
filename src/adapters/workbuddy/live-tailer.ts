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
import { readFileLinesChunked } from '../shared/chunked-file-reader.js';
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
const DEFAULT_MAX_ACTIVE_FILES = 16;
const DEFAULT_ACTIVE_WINDOW_MS = 12 * 60 * 60 * 1000;
const DB_REFRESH_TTL_MS = 10_000;
const MAX_WALK_DEPTH = 4;
const NEWLINE = 0x0a;

export interface WorkBuddyLiveTailerOptions extends WorkBuddyParserOptions {
  workBuddyRoot?: string;
  projectsDir?: string;
  pollIntervalMs?: number;
  maxActiveFiles?: number;
  activeWindowMs?: number;
  onLog?: (message: string) => void;
}

interface FileCursor {
  readonly filePath: string;
  parser: WorkBuddySessionParser;
  byteOffset: number;
  remainder: Buffer;
  ready: boolean;
}

export class WorkBuddyLiveTailer implements LiveIngestionPort {
  private readonly workBuddyRoot: string;
  private readonly projectsDir: string;
  private readonly pollIntervalMs: number;
  private readonly maxActiveFiles: number;
  private readonly activeWindowMs: number;
  private readonly parserOptions: WorkBuddyParserOptions;
  private readonly onLog: ((message: string) => void) | undefined;

  private readonly tracked = new Map<string, FileCursor>();
  private readonly pendingWatch = new Set<string>();
  private dbSessions: ReadonlyMap<string, WorkBuddyDbSessionMeta> = new Map();
  private dbSignature: string | undefined;
  private lastDbRefreshAt = 0;

  private onBatch: ((batch: LiveFactsBatch) => void) | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  private ticking = false;
  private running = false;

  constructor(options?: WorkBuddyLiveTailerOptions) {
    this.workBuddyRoot = options?.workBuddyRoot ?? defaultWorkBuddyRoot();
    this.projectsDir = options?.projectsDir ?? defaultWorkBuddyProjectsDir(this.workBuddyRoot);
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
      ...(options?.initialCwd !== undefined ? { initialCwd: options.initialCwd } : {}),
    };
  }

  async start(onBatch: (batch: LiveFactsBatch) => void): Promise<void> {
    if (this.running) return;
    this.onBatch = onBatch;
    this.running = true;

    await this.refreshDbSessions(true);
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
    this.dbSignature = undefined;
    this.lastDbRefreshAt = 0;
  }

  async watchFile(filePath: string): Promise<void> {
    const resolved = path.resolve(filePath);
    if (!this.running) {
      this.pendingWatch.add(resolved);
      return;
    }
    await this.refreshDbSessions(false);
    const existing = this.tracked.get(resolved);
    if (existing !== undefined) {
      await this.refresh(existing);
      return;
    }
    const cursor = this.createCursor(resolved);
    this.tracked.set(resolved, cursor);
    await this.replayFull(cursor);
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
    const now = Date.now();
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
      await this.discoverNewFiles();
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
      return;
    }

    const consumedEnd = cursor.byteOffset + cursor.remainder.length;
    if (!cursor.ready || info.size < consumedEnd) {
      await this.replayFull(cursor);
      return;
    }
    if (info.size === consumedEnd) return;
    await this.readIncremental(cursor, info.size);
  }

  private async scanActiveFiles(now: number): Promise<readonly string[]> {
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
    return found.map((item) => item.filePath);
  }

  private async discoverNewFiles(): Promise<void> {
    const candidates = await this.scanActiveFiles(Date.now());
    for (const filePath of candidates) {
      if (!this.running) return;
      const resolved = path.resolve(filePath);
      if (this.tracked.has(resolved)) continue;
      if (this.tracked.size >= this.maxActiveFiles) return;
      const cursor = this.createCursor(resolved);
      this.tracked.set(resolved, cursor);
      await this.replayFull(cursor);
    }
  }

  private async loadExplicitFiles(paths: Iterable<string>): Promise<void> {
    for (const filePath of paths) {
      if (!this.running) return;
      const resolved = path.resolve(filePath);
      if (this.tracked.has(resolved)) continue;
      const cursor = this.createCursor(resolved);
      this.tracked.set(resolved, cursor);
      await this.replayFull(cursor);
    }
  }

  private async replayFull(cursor: FileCursor): Promise<void> {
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

    let finalEvents = events;
    if (!cursor.parser.isMetaEmitted) {
      const meta = cursor.parser.buildSessionMeta(cursor.parser.lastTimestamp);
      const first = events[0];
      if (first !== undefined && first.parentId === null) {
        finalEvents = [meta, { ...first, parentId: meta.id } as FactEvent, ...events.slice(1)];
      } else {
        finalEvents = [meta, ...events];
      }
    }

    if (finalEvents.length > 0) {
      this.emit(finalEvents, warnings, true, cursor);
    }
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
