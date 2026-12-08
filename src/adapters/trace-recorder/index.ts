// ============================================================================
// FileTraceRecorder — AgentPulse / Vigil 黑匣子执行 Trace 记录器
//
// 设计红线：
//   1. 完全 fail-safe：任何目录创建、JSON 序列化、文件写入或轮转异常一律静默吞掉，
//      绝不能因为记黑匣子日志把 Daemon 或 AGY PreToolUse Hook 弄崩。
//   2. 严格限容：单文件默认上限 5MB，最多保留 2 个备份（.1.jsonl / .2.jsonl），
//      总磁盘占用封顶 ≤ 15MB。
//   3. 跨重启可观测：默认落盘到 ~/Library/Logs/Vigil/（兼容读取旧 ~/Library/Logs/AgentPulse/），
//      配合 CLI `trace` 合并回溯 Daemon + Hook + macOS App 的时间线。
// ============================================================================

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import type { TraceRecorderPort } from '../../ports/index.js';

const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;
const DEFAULT_MAX_BACKUPS = 2;
const DEFAULT_RECENT_LIMIT = 60;

export type TraceSource = 'daemon' | 'hook' | 'app';

export interface TraceEntry {
  readonly ts: number;
  readonly iso: string;
  readonly pid?: number;
  readonly source: string;
  readonly event: string;
  readonly [key: string]: unknown;
}

export interface FileTraceRecorderOptions {
  readonly filePath?: string;
  readonly source?: 'daemon' | 'hook';
  readonly maxBytes?: number;
  readonly maxBackups?: number;
}

export interface ReadRecentTraceOptions {
  readonly logDir?: string;
  readonly lastMs?: number;
  readonly limit?: number;
  readonly eventFilter?: string;
}

export function defaultTraceLogDir(): string {
  return join(homedir(), 'Library', 'Logs', 'Vigil');
}

export function legacyTraceLogDir(): string {
  return join(homedir(), 'Library', 'Logs', 'AgentPulse');
}

export function defaultDaemonTracePath(): string {
  return join(defaultTraceLogDir(), 'daemon-trace.jsonl');
}

export function defaultAppTracePath(): string {
  return join(defaultTraceLogDir(), 'app-trace.jsonl');
}

export function defaultDaemonStdLogPath(): string {
  return join(defaultTraceLogDir(), 'daemon.log');
}

function backupTracePath(filePath: string, index: number): string {
  if (filePath.endsWith('.jsonl')) {
    return `${filePath.slice(0, -'.jsonl'.length)}.${index}.jsonl`;
  }
  return `${filePath}.${index}`;
}

function resolveMaxBytes(raw: number | undefined): number {
  return raw !== undefined && Number.isFinite(raw) && raw > 0
    ? Math.floor(raw)
    : DEFAULT_MAX_BYTES;
}

function resolveMaxBackups(raw: number | undefined): number {
  return raw !== undefined && Number.isFinite(raw) && raw >= 0
    ? Math.floor(raw)
    : DEFAULT_MAX_BACKUPS;
}

/**
 * Append-only JSONL 黑匣子记录器（带大小轮转与完全 fail-safe 保护）。
 */
export class FileTraceRecorder implements TraceRecorderPort {
  readonly filePath: string;
  readonly source: 'daemon' | 'hook';
  private readonly maxBytes: number;
  private readonly maxBackups: number;
  private dirCreated = false;
  private currentBytes: number | undefined;

  constructor(options: FileTraceRecorderOptions = {}) {
    this.filePath = options.filePath ?? defaultDaemonTracePath();
    this.source = options.source ?? 'daemon';
    this.maxBytes = resolveMaxBytes(options.maxBytes);
    this.maxBackups = resolveMaxBackups(options.maxBackups);
  }

  record(event: string, data?: Readonly<Record<string, unknown>>): void {
    try {
      if (typeof event !== 'string' || event.length === 0) {
        return;
      }
      if (!this.dirCreated) {
        mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 });
        this.dirCreated = true;
      }
      if (this.currentBytes === undefined) {
        this.currentBytes = this.readExistingSize();
      }

      const now = Date.now();
      const payload: Record<string, unknown> = {
        ts: now,
        iso: new Date(now).toISOString(),
        pid: process.pid,
        source: this.source,
        event,
        ...(data ?? {}),
      };
      const line = `${JSON.stringify(payload)}\n`;
      const lineBytes = Buffer.byteLength(line, 'utf8');

      if (this.currentBytes > 0 && this.currentBytes + lineBytes > this.maxBytes) {
        this.rotate();
      }

      appendFileSync(this.filePath, line, 'utf8');
      this.currentBytes += lineBytes;
    } catch {
      // 完全 fail-safe：黑匣子日志写入/轮转失败绝不影响主流程。
    }
  }

  private readExistingSize(): number {
    try {
      return statSync(this.filePath).size;
    } catch {
      return 0;
    }
  }

  private rotate(): void {
    if (this.maxBackups <= 0) {
      try {
        unlinkSync(this.filePath);
      } catch {
        /* 忽略 */
      }
      this.currentBytes = 0;
      return;
    }

    for (let index = this.maxBackups; index >= 2; index -= 1) {
      const olderSrc = backupTracePath(this.filePath, index - 1);
      const olderDst = backupTracePath(this.filePath, index);
      if (existsSync(olderSrc)) {
        renameSync(olderSrc, olderDst);
      }
    }

    if (existsSync(this.filePath)) {
      renameSync(this.filePath, backupTracePath(this.filePath, 1));
    }
    this.currentBytes = 0;
  }
}

function parseTraceLine(line: string, fallbackSource: string): TraceEntry | undefined {
  const trimmed = line.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return undefined;
  }
  const obj = parsed as Record<string, unknown>;
  const ts = obj['ts'];
  const event = obj['event'];
  if (typeof ts !== 'number' || !Number.isFinite(ts) || typeof event !== 'string' || event.length === 0) {
    return undefined;
  }
  const source =
    typeof obj['source'] === 'string' && obj['source'].trim().length > 0
      ? obj['source'].trim()
      : fallbackSource;
  const iso =
    typeof obj['iso'] === 'string' && obj['iso'].trim().length > 0
      ? obj['iso'].trim()
      : new Date(ts).toISOString();
  const pid =
    typeof obj['pid'] === 'number' && Number.isFinite(obj['pid']) ? obj['pid'] : undefined;

  return {
    ...obj,
    ts,
    iso,
    source,
    event,
    ...(pid === undefined ? {} : { pid }),
  };
}

interface ParsedFileTrace {
  readonly entries: TraceEntry[];
  readonly minTs?: number;
}

function readTraceFile(
  filePath: string,
  fallbackSource: string,
  cutoff: number | undefined,
  eventNeedle: string | undefined,
): ParsedFileTrace {
  let content: string;
  try {
    content = readFileSync(filePath, 'utf8');
  } catch {
    return { entries: [] };
  }

  const entries: TraceEntry[] = [];
  let minTs: number | undefined;
  for (const line of content.split(/\r?\n/u)) {
    const entry = parseTraceLine(line, fallbackSource);
    if (entry === undefined) {
      continue;
    }
    if (minTs === undefined || entry.ts < minTs) {
      minTs = entry.ts;
    }
    if (cutoff !== undefined && entry.ts < cutoff) {
      continue;
    }
    if (eventNeedle !== undefined && !entry.event.toLowerCase().includes(eventNeedle)) {
      continue;
    }
    entries.push(entry);
  }
  return {
    entries,
    ...(minTs === undefined ? {} : { minTs }),
  };
}

function readDirTraceEntries(
  logDir: string,
  limit: number,
  cutoff: number | undefined,
  eventNeedle: string | undefined,
): TraceEntry[] {
  const daemonPrimaryPath = join(logDir, 'daemon-trace.jsonl');
  const daemonPrimary = readTraceFile(daemonPrimaryPath, 'daemon', cutoff, eventNeedle);
  const daemonEntries = [...daemonPrimary.entries];

  if (
    daemonEntries.length < limit &&
    (cutoff === undefined || daemonPrimary.minTs === undefined || daemonPrimary.minTs >= cutoff)
  ) {
    const daemonBackupPath = backupTracePath(daemonPrimaryPath, 1);
    const daemonBackup = readTraceFile(daemonBackupPath, 'daemon', cutoff, eventNeedle);
    daemonEntries.push(...daemonBackup.entries);
  }

  const appPrimaryPath = join(logDir, 'app-trace.jsonl');
  const appPrimary = readTraceFile(appPrimaryPath, 'app', cutoff, eventNeedle);

  const hookPrimaryPath = join(logDir, 'hook-trace.jsonl');
  const hookPrimary = readTraceFile(hookPrimaryPath, 'hook', cutoff, eventNeedle);

  return [...daemonEntries, ...appPrimary.entries, ...hookPrimary.entries];
}

function traceDedupeKey(entry: TraceEntry): string {
  return `${entry.ts}|${entry.source}|${entry.event}|${entry.pid ?? ''}`;
}

/**
 * 合并读取 daemon-trace.jsonl（必要时含 .1.jsonl）、app-trace.jsonl 与 hook-trace.jsonl，
 * 未显式指定 logDir 时同时兼容读取 legacy ~/Library/Logs/AgentPulse/ 目录；
 * 去重相同 (ts, source, event, pid) 条目后按 ts 升序排列，支持 lastMs、event 子串过滤与最新 N 条截断。
 */
export function readRecentTraceEntries(options: ReadRecentTraceOptions = {}): TraceEntry[] {
  const explicitLogDir = options.logDir;
  const limit =
    options.limit !== undefined && Number.isFinite(options.limit) && options.limit > 0
      ? Math.floor(options.limit)
      : DEFAULT_RECENT_LIMIT;
  const cutoff =
    options.lastMs !== undefined && Number.isFinite(options.lastMs) && options.lastMs > 0
      ? Date.now() - options.lastMs
      : undefined;
  const rawFilter = options.eventFilter?.trim();
  const eventNeedle = rawFilter !== undefined && rawFilter.length > 0 ? rawFilter.toLowerCase() : undefined;

  const dirsToRead: string[] = [];
  if (explicitLogDir !== undefined) {
    dirsToRead.push(explicitLogDir);
  } else {
    const primaryDir = defaultTraceLogDir();
    dirsToRead.push(primaryDir);
    const legacyDir = legacyTraceLogDir();
    if (legacyDir !== primaryDir && existsSync(legacyDir)) {
      dirsToRead.push(legacyDir);
    }
  }

  const seen = new Set<string>();
  const merged: TraceEntry[] = [];
  for (const dir of dirsToRead) {
    for (const entry of readDirTraceEntries(dir, limit, cutoff, eventNeedle)) {
      const key = traceDedupeKey(entry);
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      merged.push(entry);
    }
  }

  merged.sort((left, right) => left.ts - right.ts);
  if (merged.length <= limit) {
    return merged;
  }
  return merged.slice(merged.length - limit);
}
