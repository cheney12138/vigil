// ============================================================================
// Codex Rollout JSONL 实时增量尾随监听适配器（LiveIngestionPort 实现）
//
// 要点：
// 1. UTF-8 安全字节偏移尾随（Buffer remainder 仅按 `\n` 切完整行，不切断多字节字符）；
// 2. 文件截断/重写时自动全量重放并以 `reset: true` 发射；
// 3. 每个文件维护独立的 `CodexRolloutParser` 状态机，流式追加行只发射增量 FactEvent；
// 4. 自动读取 `<codexRoot>/state_*.sqlite` 的 `thread_spawn_edges` 补齐 subagent parentSession。
// ============================================================================

import { open, readdir, stat } from 'node:fs/promises';
import path from 'node:path';

import type { FactEvent } from '../../domain/types.js';
import type { LiveFactsBatch, LiveIngestionPort } from '../../ports/live.js';
import { readFileLinesChunked } from '../shared/chunked-file-reader.js';
import {
  defaultCodexRoot,
  defaultCodexSessionsDir,
  readCodexParentEdges,
} from './db-reader.js';
import {
  CODEX_AGENT_TYPE,
  CodexRolloutParser,
  type CodexParserOptions,
} from './parser.js';

const DEFAULT_POLL_INTERVAL_MS = 800;
const DEFAULT_MAX_ACTIVE_FILES = 16;
const DEFAULT_ACTIVE_WINDOW_MS = 12 * 60 * 60 * 1000;
const DB_REFRESH_TTL_MS = 10_000;
const MAX_WALK_DEPTH = 4;
const NEWLINE = 0x0a;

export interface CodexLiveTailerOptions extends CodexParserOptions {
  readonly codexRoot?: string;
  readonly sessionsDir?: string;
  readonly pollIntervalMs?: number;
  readonly maxActiveFiles?: number;
  readonly activeWindowMs?: number;
  readonly onLog?: (message: string) => void;
}

interface FileCursor {
  readonly filePath: string;
  parser: CodexRolloutParser;
  byteOffset: number;
  remainder: Buffer;
  ready: boolean;
}

export class CodexLiveTailer implements LiveIngestionPort {
  private readonly codexRoot: string;
  private readonly sessionsDir: string;
  private readonly pollIntervalMs: number;
  private readonly maxActiveFiles: number;
  private readonly activeWindowMs: number;
  private readonly parserOptions: CodexParserOptions;
  private readonly onLog: ((message: string) => void) | undefined;

  private readonly tracked = new Map<string, FileCursor>();
  private readonly pendingWatch = new Set<string>();
  private parentEdges: ReadonlyMap<string, string> = new Map();
  private cachedDbPath: string | undefined;
  private dbSignature: string | undefined;
  private lastDbRefreshAt = 0;

  private onBatch: ((batch: LiveFactsBatch) => void) | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  private ticking = false;
  private running = false;

  constructor(options?: CodexLiveTailerOptions) {
    this.codexRoot = options?.codexRoot ?? defaultCodexRoot();
    this.sessionsDir = options?.sessionsDir ?? defaultCodexSessionsDir(this.codexRoot);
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

    await this.refreshParentEdges(true);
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
    this.cachedDbPath = undefined;
    this.dbSignature = undefined;
    this.lastDbRefreshAt = 0;
  }

  async watchFile(filePath: string): Promise<void> {
    const resolved = path.resolve(filePath);
    if (!this.running) {
      this.pendingWatch.add(resolved);
      return;
    }
    await this.refreshParentEdges(this.cachedDbPath === undefined);
    const existing = this.tracked.get(resolved);
    if (existing !== undefined) {
      await this.refresh(existing);
      return;
    }
    const cursor = this.createCursor(resolved);
    this.tracked.set(resolved, cursor);
    await this.replayFull(cursor);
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

  private createParser(filePath: string): CodexRolloutParser {
    return new CodexRolloutParser({
      ...this.parserOptions,
      sourcePath: filePath,
      resolveParentSessionId: (sessionId) => this.parentEdges.get(sessionId),
    });
  }

  private async resolveLatestStateDbPath(): Promise<string | undefined> {
    let entries: string[];
    try {
      entries = await readdir(this.codexRoot);
    } catch {
      return undefined;
    }
    const candidates: Array<{ filePath: string; version: number; mtimeMs: number }> = [];
    for (const name of entries) {
      if (!/^state_.*\.sqlite$/u.test(name)) continue;
      const fullPath = path.join(this.codexRoot, name);
      try {
        const info = await stat(fullPath);
        if (!info.isFile()) continue;
        const versionMatch = /^state_(\d+)\.sqlite$/u.exec(name);
        const version = versionMatch?.[1] !== undefined ? Number(versionMatch[1]) : -1;
        candidates.push({
          filePath: fullPath,
          version: Number.isFinite(version) ? version : -1,
          mtimeMs: info.mtimeMs,
        });
      } catch {
        // Ignore unreadable or concurrently removed files.
      }
    }
    if (candidates.length === 0) return undefined;
    candidates.sort((a, b) => {
      if (a.version !== b.version) return b.version - a.version;
      return b.mtimeMs - a.mtimeMs;
    });
    return candidates[0]?.filePath;
  }

  private async refreshParentEdges(force: boolean): Promise<void> {
    const now = Date.now();
    if (force || this.cachedDbPath === undefined || now - this.lastDbRefreshAt >= DB_REFRESH_TTL_MS) {
      this.cachedDbPath = await this.resolveLatestStateDbPath();
    }
    const dbPath = this.cachedDbPath;
    if (dbPath === undefined) {
      if (!force && this.dbSignature === 'missing' && now - this.lastDbRefreshAt < DB_REFRESH_TTL_MS) {
        return;
      }
      this.dbSignature = 'missing';
      this.lastDbRefreshAt = now;
      if (this.parentEdges.size > 0) {
        this.parentEdges = new Map();
      }
      return;
    }
    const [dbStat, walStat] = await Promise.all([
      stat(dbPath).catch(() => undefined),
      stat(`${dbPath}-wal`).catch(() => undefined),
    ]);
    const sig =
      `${dbPath}|` +
      `${dbStat !== undefined ? `${dbStat.mtimeMs}:${dbStat.size}` : 'missing'}|` +
      `${walStat !== undefined ? `${walStat.mtimeMs}:${walStat.size}` : 'missing'}`;
    if (!force && sig === this.dbSignature && now - this.lastDbRefreshAt < DB_REFRESH_TTL_MS) {
      return;
    }
    this.dbSignature = sig;
    this.lastDbRefreshAt = now;
    this.parentEdges = readCodexParentEdges({ codexRoot: this.codexRoot, dbPath });
  }

  private async tick(): Promise<void> {
    if (!this.running || this.ticking) return;
    this.ticking = true;
    try {
      await this.refreshParentEdges(false);
      for (const cursor of [...this.tracked.values()]) {
        if (!this.running) return;
        await this.refresh(cursor);
      }
      if (!this.running) return;
      await this.discoverNewFiles();
    } catch (error) {
      this.onLog?.(`Codex tailer tick 异常: ${(error as Error).message}`);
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
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (depth < MAX_WALK_DEPTH) await walk(fullPath, depth + 1);
          continue;
        }
        if (
          !entry.isFile() ||
          !entry.name.startsWith('rollout-') ||
          !entry.name.endsWith('.jsonl')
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

    await walk(this.sessionsDir, 0);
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
        // Keep agent_message paired with an immediately following token_count line inside the same feed() call.
        const mayPrecedingTokenCount =
          line.includes('agent_message') || line.includes('"assistant"');
        if (batchChars >= 512 * 1024 || (batchChars >= 128 * 1024 && !mayPrecedingTokenCount)) {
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
      const meta = cursor.parser.buildSyntheticSessionMeta(cursor.parser.lastTimestamp);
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
      agentType: CODEX_AGENT_TYPE,
      cwd: cursor.parser.knownCwd,
      sourcePath: cursor.filePath,
      events,
      reset,
      warnings,
    };
    try {
      onBatch(batch);
    } catch (error) {
      this.onLog?.(`Codex tailer onBatch 异常: ${(error as Error).message}`);
    }
  }
}
